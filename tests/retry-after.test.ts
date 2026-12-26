import { saveTimeZone } from "database/account";
import { findApp } from "database/app";
import { resumeApp, tryAppNow, updateApp } from "database/controls";
import { findHome, findStatusLine } from "database/home";
import { findHomeTable } from "database/home-table";
import { openQueue } from "database/open-queue";
import { findOutagePanel } from "database/outage-panel";
import { rules } from "database/rules";
import { afterAll, expect, test, vi } from "vitest";
import { tellState } from "../dashboard/lib/app-status.ts";
import {
  apps,
  CLOCK_SLACK_MS,
  pool,
  prisma,
  runWorker,
  sendTo,
  until,
} from "./event-path.ts";
import { at, lookForMessagesAt } from "./look-for-messages.ts";
import type { PlayedApp } from "./play-apps.ts";

// Not plain imports: the types of the dashboard are checked with its own settings, not with those of the tests.
const { HomeTable } = await vi.importActual<{
  HomeTable: (props: {
    table: Awaited<ReturnType<typeof findHomeTable>>;
    home: Awaited<ReturnType<typeof findHome>>;
    timeZone: string;
  }) => unknown;
}>("../dashboard/components/home-table.tsx");
const { renderToStaticMarkup } = await vi.importActual<{
  renderToStaticMarkup: (element: unknown) => string;
}>("../dashboard/node_modules/react-dom/server.js");

// As the dashboard has it.
const queue = openQueue(pool, "pgboss");
afterAll(() => queue.stop());

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ZONE = "Asia/Kolkata";
// Between the reply of the app and the save of the next try.
const SAVE_MS = 3_000;
// Three failures in a row take no time, and the longest wait stays 30 minutes.
const QUICK_PAUSE = { secondsBetweenTries: [0, 0, 0, 1800] };

type Answer = NonNullable<ReturnType<NonNullable<PlayedApp["answer"]>>>;

const refuse = (status: number, retryAfter?: string): Answer => ({
  status,
  headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter },
});

/** From now on the app gives these answers one after another, and then goes on with the last one. */
function answerWith(app: PlayedApp, ...answers: Answer[]) {
  const before = app.requests.length;
  app.answer = () =>
    answers[Math.min(app.requests.length - before, answers.length) - 1];
}

/** The time on a clock in India, 5 and a half hours ahead of UTC. */
const inIndia = (time: Date | number | null | undefined) =>
  new Date(Number(time) + 5.5 * 60 * MINUTE).toISOString().slice(11, 16);

/** An account in India with one app, which is messaged after a minute, and what its owner can read and press. */
async function openAccount(app: PlayedApp) {
  const account = await sendTo([app.url]);
  const { accountId } = account;
  await saveTimeZone(prisma, accountId, ZONE);
  const { id: appId } = await prisma.app.findFirstOrThrow({
    where: { accountId },
  });
  await updateApp(prisma, accountId, appId, { minutesBeforeFailingMessage: 1 });
  const press = [prisma, queue, accountId, appId] as const;
  const home = () => findHome(prisma, accountId, ZONE);
  const outage = async () => {
    const [newest] = (await account.outagesOf(app.url)).last24Hours;
    if (!newest) throw new Error("There is no outage");
    return newest;
  };
  return {
    ...account,
    home,
    facts: async () => (await home()).happeningNow[0]?.facts ?? [],
    line: async () => (await findStatusLine(prisma, accountId)).text,
    outage,
    /** Until when the app asked us to wait with its last reply to the first event. */
    askedUntil: async (seconds = 600) => {
      const [event] = await account.events();
      const last = event?.deliveries[0]?.tries.at(-1)?.finishedAt;
      return Number(last) + seconds * 1000;
    },
    panel: async () => {
      const { id } = await outage();
      return findOutagePanel(prisma, accountId, id, ZONE, 50);
    },
    /** The first line of the app's page. */
    page: async () => {
      const found = await findApp(prisma, accountId, appId);
      return found && tellState(found, ZONE);
    },
    /** The words of the table on Home. */
    table: async () => {
      const table = await findHomeTable(prisma, accountId);
      const shown = HomeTable({ table, home: await home(), timeZone: ZONE });
      return renderToStaticMarkup(shown).replace(/<[^>]+>/g, "");
    },
    paused: (routes = 1) =>
      until(
        async () =>
          (await account.routesTo(app.url)).filter(
            ({ state }) => state === "paused",
          ).length === routes,
      ),
    /** Presses Try now and waits until the reply is saved. */
    tryNow: async () => {
      const before = app.requests.length;
      await tryAppNow(...press);
      await until(async () => {
        const { steps } = await outage();
        const checks = steps.filter(({ failedTry }) => failedTry).length;
        const [route] = await account.routesTo(app.url);
        return (
          app.requests.length > before &&
          checks === app.requests.length - 3 &&
          route?.isBeingChecked === false
        );
      });
    },
    resume: () => resumeApp(...press),
    lookAt: async (time: number) => {
      await lookForMessagesAt(time);
      const [message] = await account.messages();
      if (!message) throw new Error("There is no message");
      return message;
    },
  };
}

/** When the next check of the only paused route goes out. */
async function nextCheckAt() {
  const { rows } = await pool.query<{ at: Date }>(
    `select start_after as at from pgboss.job where data ? 'routeId' and state = 'created'`,
  );
  expect(rows).toHaveLength(1);
  return Number(rows[0]?.at);
}

test("the next try waits as long as the app asks, never shorter than usual and never longer than the longest usual wait", async () => {
  const [usual = 0] = rules.secondsBetweenTries;
  const longest = Math.max(...rules.secondsBetweenTries);
  const inFiveMinutes = Math.ceil(Date.now() / 1000 + 300) * 1000;
  const date = new Date(inFiveMinutes).toUTCString();
  const [, day, month, year, clock] = date.split(" ");
  const weekday = new Date(inFiveMinutes).toLocaleDateString("en-GB", {
    weekday: "long",
    timeZone: "UTC",
  });
  const cases: {
    status: number;
    asks?: string;
    waits?: number;
    until?: number;
  }[] = [
    { status: 429, asks: "120", waits: 120 },
    { status: 503, asks: "120", waits: 120 },
    { status: 429, asks: date, until: inFiveMinutes },
    { status: 503, asks: date, until: inFiveMinutes },
    // The two older forms of an HTTP date.
    {
      status: 429,
      asks: `${weekday}, ${String(day)}-${String(month)}-${String(year?.slice(2))} ${String(clock)} GMT`,
      until: inFiveMinutes,
    },
    {
      status: 429,
      asks: `${weekday.slice(0, 3)} ${String(month)} ${String(day).replace(/^0/, " ")} ${String(clock)} ${String(year)}`,
      until: inFiveMinutes,
    },
    // Shorter than usual, or over already.
    { status: 429, asks: "3", waits: usual },
    { status: 429, asks: "0", waits: usual },
    { status: 429, asks: new Date(0).toUTCString(), waits: usual },
    // Longer than the longest.
    { status: 429, asks: "86400", waits: longest },
    { status: 429, asks: "9".repeat(400), waits: longest },
    {
      status: 503,
      asks: new Date(Date.now() + 3 * DAY).toUTCString(),
      waits: longest,
    },
    // Not valid.
    ...[
      "soon",
      "",
      "-120",
      "120.5",
      "1e3",
      "120 seconds",
      new Date(inFiveMinutes).toISOString(),
      `Xyz, 99 ${String(month)} ${String(year)} ${String(clock)} GMT`,
    ].map((asks) => ({ status: 429, asks, waits: usual })),
    // Not asked, or not with one of the two codes.
    { status: 429, waits: usual },
    { status: 503, waits: usual },
    { status: 500, asks: "120", waits: usual },
    { status: 302, asks: "120", waits: usual },
  ];
  const played = cases.map(({ status, asks }) => {
    const app = apps.add();
    app.answer = () => refuse(status, asks);
    return app;
  });
  const { post, events } = await sendTo(played.map(({ url }) => url));
  await runWorker();
  await post();
  const deliveries = async () => (await events())[0]?.deliveries ?? [];
  await until(async () =>
    (await deliveries()).every(
      ({ tries: [first], nextTryAt }) => first?.outcome && nextTryAt,
    ),
  );

  const waited = (await deliveries()).map(
    ({ nextTryAt, tries: [first] }, index) => {
      const { status, asks, waits = 0, until } = cases[index] ?? {};
      const from = Number(first?.finishedAt);
      const lateBy = Number(nextTryAt) - (until ?? from + waits * 1000);
      return {
        status,
        asks,
        // Our own saves have whole milliseconds.
        isRight: lateBy >= -1 && lateBy < SAVE_MS,
      };
    },
  );
  expect(waited).toEqual(
    cases.map(({ status, asks }) => ({ status, asks, isRight: true })),
  );
}, 30_000);

test("the app gets nothing before the time it asked for, neither a next try nor a check", async () => {
  const [tried, checked] = [apps.add(), apps.add()];
  answerWith(tried, refuse(429, "4"), { status: 200 });
  answerWith(checked, refuse(429), refuse(429), refuse(429, "4"), {
    status: 200,
  });
  const { post, finished } = await sendTo([tried.url, checked.url]);
  await runWorker({
    secondsBetweenTries: [0, 0, 0, 1800],
    secondsBetweenChecks: 1,
  });
  await post();
  await finished();
  const gap = ({ requests }: PlayedApp) =>
    Number(requests.at(-1)?.at) - Number(requests.at(-2)?.at);
  expect(tried.requests).toHaveLength(2);
  expect(gap(tried)).toBeGreaterThanOrEqual(4_000 - CLOCK_SLACK_MS);
  expect(checked.requests).toHaveLength(4);
  expect(gap(checked)).toBeGreaterThanOrEqual(4_000 - CLOCK_SLACK_MS);
}, 30_000);

test.each([
  { asks: "600", waits: 600, isAsked: true },
  { asks: "86400", waits: 1800, isAsked: true },
  { asks: "5", waits: 60, isAsked: false },
  { asks: undefined, waits: 60, isAsked: false },
])(
  "the next check of a paused route goes out $waits seconds later when the app asks for $asks",
  async ({ asks, waits, isAsked }) => {
    const app = apps.add();
    answerWith(app, refuse(429), refuse(429), refuse(429, asks));
    const owner = await openAccount(app);
    await runWorker(QUICK_PAUSE);
    await owner.post();
    await owner.paused();
    const pausedAt = Number((await owner.outage()).pausedAt);
    const checkAt = await nextCheckAt();
    const lateBy = checkAt - pausedAt - waits * 1000;
    expect(Math.abs(lateBy)).toBeLessThan(SAVE_MS);

    const usual = "We try again every minute.";
    const [fact = ""] = await owner.facts();
    if (!isAsked) {
      expect(fact).toContain(usual);
      expect(fact).not.toContain("asked");
      return;
    }
    expect(fact).toContain(
      `The app asked us to wait. We try again at ${inIndia(await owner.askedUntil(waits))}.`,
    );
    expect(fact).not.toContain(usual);
    // The wait is over, and the next check is on its way.
    const [later] = await at(pausedAt + waits * 1000 + SAVE_MS, owner.facts);
    expect(later).toMatch(/ We try again every (minute|5 minutes)\. /);
    expect(later).not.toContain("asked");
  },
);

test("the first check also waits for what the app asked of an earlier one of the failures", async () => {
  const app = apps.add();
  app.answer = ({ body }) =>
    body.toString() === "asked" ? refuse(429, "600") : refuse(500);
  const owner = await openAccount(app);
  await runWorker(QUICK_PAUSE);
  await owner.post("asked");
  await until(() => app.requests.length === 1);
  await owner.post("other");
  await owner.paused();
  expect(
    Math.abs((await nextCheckAt()) - (await owner.askedUntil())),
  ).toBeLessThanOrEqual(CLOCK_SLACK_MS);
});

test("Try now and Resume send at once while the app has asked us to wait", async () => {
  const app = apps.add();
  app.answer = () => refuse(429, "600");
  const owner = await openAccount(app);
  await runWorker({ ...QUICK_PAUSE, failuresInARowBeforePause: 1 });
  await owner.post();
  await owner.paused();
  expect((await owner.facts())[0]).toContain("The app asked us to wait.");

  // No reply yet, so nothing says that it waits.
  app.answer = () => ({ ...refuse(429), afterMs: 1_500 });
  await tryNowOf(owner.accountId);
  await until(() => app.open === 1);
  expect((await owner.facts())[0]).toContain("We try again every minute.");
  await until(async () => (await owner.facts()).length === 3);
  expect((await owner.facts())[0]).toContain("We try again every minute.");

  app.answer = () => refuse(429, "600");
  await tryNowOf(owner.accountId);
  await until(async () =>
    Boolean((await owner.facts())[0]?.includes("The app asked us to wait.")),
  );
  app.answer = () => ({ status: 200 });
  await owner.resume();
  await owner.finished();
  expect(app.requests).toHaveLength(4);
}, 30_000);

/** Presses Try now on the only app of the account. */
async function tryNowOf(accountId: string) {
  const { id } = await prisma.app.findFirstOrThrow({ where: { accountId } });
  await tryAppNow(prisma, queue, accountId, id);
}

test("with two senders the page tells how often it tries the one that does not have to wait", async () => {
  const app = apps.add();
  app.answer = ({ body }) =>
    body.toString() === "asked" ? refuse(429, "600") : refuse(500);
  const owner = await openAccount(app);
  const postFromShopify = await owner.addPoster("shopify");
  await runWorker({ ...QUICK_PAUSE, failuresInARowBeforePause: 1 });
  await owner.post("asked");
  await owner.paused();
  expect((await owner.home()).sentence).toBe("Orders app is rate limited.");
  await postFromShopify("other");
  await owner.paused(2);
  const { sentence } = await owner.home();
  expect(sentence).toBe("Orders app is failing.");
  expect((await owner.facts())[0]).toContain("We try again every minute.");
});

test("an app is called rate limited while its latest failed reply is a 429, on every page and in the emails", async () => {
  const app = apps.add();
  answerWith(app, refuse(500), refuse(500), refuse(429, "600"));
  const owner = await openAccount(app);
  await runWorker(QUICK_PAUSE);
  await owner.post();
  await owner.paused();
  const { startedAt, pausedAt } = await owner.outage();
  const since = inIndia(startedAt);
  const dueAt = inIndia(Number(pausedAt) + MINUTE);
  const asked = `The app asked us to wait. We try again at ${inIndia(await owner.askedUntil())}.`;

  expect(await owner.home()).toMatchObject({
    sentence: "Orders app is rate limited.",
    under: "You don't need to do anything yet.",
  });
  expect(await owner.facts()).toEqual([
    `Rate limited since ${since}. ${asked} If it is still rate limited at ${dueAt}, we will email you.`,
    "1 event waiting, nothing is lost. Last reply: 429 Too Many Requests.",
  ]);
  expect(await owner.line()).toBe(
    "Orders app is rate limited. Nothing needs you yet",
  );
  expect(await owner.table()).toContain(`Rate limited since ${since}`);
  expect(await owner.table()).toContain("1 waited, still rate limited");
  expect(await owner.table()).not.toContain("ailing");
  expect(await owner.page()).toBe(`Rate limited since ${since}. ${asked}`);
  expect(await owner.panel()).toMatchObject({
    summary: `Rate limited since ${since}. ${asked}`,
    message: `If it is still rate limited at ${dueAt}, we will email you.`,
    lastReply: "429 Too Many Requests",
  });
  const first = Number(pausedAt) + 2 * MINUTE;
  const message = await owner.lookAt(first);
  expect(message.subject).toBe(
    "[Action needed] Orders app is rate limited. 1 event is waiting",
  );
  expect(message.body).toBe(
    `Orders app has been rate limited since ${since}, for 2 minutes now. It has failed every delivery.

1 event is waiting: 1 from Stripe.
Last reply from the app: 429 Too Many Requests.

${asked} When the app answers, we will send everything that is waiting. You do not need to re-send anything.

We will email you when it is working again.

Open Orders app in Catchup`,
  );

  // It fails in another way, and the words follow.
  answerWith(app, refuse(500));
  await owner.tryNow();
  expect((await owner.home()).sentence).toBe("Orders app is failing.");
  const [failing, , pressed] = await owner.facts();
  expect(failing).toContain(`Failing since ${since}. We try again every`);
  expect(pressed).toMatch(/Still failing\.$/);
  expect(await owner.line()).toBe(
    "Orders app is failing. Nothing needs you yet",
  );
  expect(await owner.table()).toContain(`Failing since ${since}`);
  expect(await owner.table()).toContain("1 waited, still failing");
  expect(await owner.table()).not.toContain("ate limited");
  expect(await owner.page()).toBe(
    `Failing since ${since}. We try again every minute.`,
  );
  expect((await owner.panel())?.summary).toBe(
    `Failing since ${since}. We try again every minute.`,
  );
  expect((await owner.lookAt(first + DAY)).subject).toBe(
    "[Action needed] Orders app is still failing",
  );

  // And back.
  answerWith(app, refuse(429));
  await owner.tryNow();
  expect((await owner.facts())[2]).toBe(
    "You pressed Try now. Orders app replied: 429 Too Many Requests. Still rate limited.",
  );
  const reminder = await owner.lookAt(first + 2 * DAY);
  expect(reminder.subject).toBe(
    "[Action needed] Orders app is still rate limited",
  );
  expect(reminder.body).toMatch(/^Orders app is still rate limited, since /);

  // After a Resume, until the app answers.
  app.answer = () => ({ status: 200, afterMs: 3_000 });
  await owner.resume();
  const again = "Orders app was rate limited, and we are trying it again.";
  expect((await owner.home()).under).toBe(again);
  expect((await owner.panel())?.summary).toBe(again);
  expect(await owner.page()).toBe(`Rate limited since ${since}.`);
  await owner.finished();
  expect((await owner.panel())?.summary).toMatch(/^Orders app failed for /);
}, 60_000);

test("a rate limited app that we stopped trying is told as before", async () => {
  const app = apps.add();
  app.answer = () => refuse(429);
  const owner = await openAccount(app);
  await runWorker({
    ...QUICK_PAUSE,
    secondsBetweenChecks: 1,
    checkingStopsAfterSeconds: 2,
  });
  await owner.post();
  await until(async () => (await owner.home()).needsYou.length === 1);
  expect((await owner.home()).needsYou[0]?.title).toMatch(
    /^Orders app has failed for \d+ seconds?$/,
  );
  expect(await owner.line()).toBe(
    "Orders app has failed and we stopped trying",
  );
  expect(await owner.table()).toContain("Stopped trying, rate limited since");
  expect((await owner.lookAt(Date.now())).subject).toMatch(
    /^\[Action needed\] Orders app has failed for \d+ seconds? and we have stopped trying$/,
  );
}, 30_000);
