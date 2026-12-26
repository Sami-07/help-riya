import { setTimeout as sleep } from "node:timers/promises";
import { findSendersAndApps, saveTimeZone } from "database/account";
import { findApp } from "database/app";
import { pauseApp, resumeApp, tryAppNow, updateApp } from "database/controls";
import { findHome, findStatusLine } from "database/home";
import { findHomeTable } from "database/home-table";
import { openQueue } from "database/open-queue";
import { findOutagePanel } from "database/outage-panel";
import { rules } from "database/rules";
import { afterAll, afterEach, expect, test, vi } from "vitest";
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

const login = vi.hoisted(() => ({ accountId: "" }));

// Clerk signs in only with its own servers. Everything after the sign-in is real.
vi.mock("../dashboard/lib/account.ts", async () => {
  const { prisma } = await import("./event-path.ts");
  return {
    prisma,
    getAccount: () => ({ id: login.accountId, timeZone: "Asia/Kolkata" }),
    getSendersAndApps: () => findSendersAndApps(prisma, login.accountId),
  };
});

// Not plain imports: the types of the dashboard are checked with its own settings, not with those of the tests.
const { HomeTable } = await vi.importActual<{
  HomeTable: (props: {
    table: Awaited<ReturnType<typeof findHomeTable>>;
    home: Awaited<ReturnType<typeof findHome>>;
    timeZone: string;
  }) => unknown;
}>("../dashboard/components/home-table.tsx");
const { HomeRows } = await vi.importActual<{
  HomeRows: (props: {
    home: Awaited<ReturnType<typeof findHome>>;
    timeZone: string;
  }) => unknown;
}>("../dashboard/components/home-rows.tsx");
const { TestAppSwitch } = await vi.importActual<{
  TestAppSwitch: (props: {
    appId: string;
    position: string;
    waitSeconds: number;
  }) => unknown;
}>("../dashboard/components/test-app-switch.tsx");
const { createElement } = await vi.importActual<{
  createElement: (type: unknown, props: object) => unknown;
}>("../dashboard/node_modules/react/index.js");
const { default: AppPage } = await vi.importActual<{
  default: (props: {
    params: Promise<{ id: string }>;
    searchParams: Promise<Record<string, string>>;
  }) => Promise<unknown>;
}>("../dashboard/app/(dashboard)/apps/[id]/page.tsx");
const { renderToStaticMarkup } = await vi.importActual<{
  renderToStaticMarkup: (element: unknown) => string;
}>("../dashboard/node_modules/react-dom/server.js");

// As the dashboard has it.
const queue = openQueue(pool, "pgboss");
afterAll(() => queue.stop());

const { secondsBetweenReminders } = rules;
afterEach(() => {
  rules.secondsBetweenReminders = secondsBetweenReminders;
});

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

const textOf = (element: unknown) =>
  renderToStaticMarkup(element)
    .replace(/<[^>]+>/g, " ")
    .replaceAll("&#x27;", "'")
    .replace(/\s+/g, " ");

/** A reply that stays out until `end` is called. */
function openEnd() {
  let end = () => {};
  const after = new Promise<void>((resolve) => {
    end = resolve;
  });
  return {
    after,
    end: () => {
      end();
    },
  };
}

/** An account in India with one app, which is messaged after a minute, and what its owner can read and press. */
async function openAccount(app: PlayedApp) {
  const account = await sendTo([app.url]);
  const { accountId } = account;
  login.accountId = accountId;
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
    /** Until when the app asked us to wait with its last reply to this event. */
    askedUntil: async (seconds = 600, index = 0) => {
      const event = (await account.events())[index];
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
    /** All the words of the app's page. */
    wholePage: async () =>
      textOf(
        await AppPage({
          params: Promise.resolve({ id: appId }),
          searchParams: Promise.resolve({}),
        }),
      ),
    /** The words of the rows on Home. */
    rows: async () => textOf(HomeRows({ home: await home(), timeZone: ZONE })),
    moveTo: (url: string) => updateApp(prisma, accountId, appId, { url }),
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
    pause: () => pauseApp(...press),
    resume: () => resumeApp(...press),
    lookAt: async (time: number) => {
      await lookForMessagesAt(time);
      const [message] = await account.messages();
      if (!message) throw new Error("There is no message");
      return message;
    },
  };
}

/** Brings the next check of the only paused route up now, and waits until the worker is done with it. */
async function wakeCheck() {
  const { rows } = await pool.query<{ id: string }>(
    `update pgboss.job set start_after = now() - interval '1 second' where data ? 'routeId' and state = 'created' returning id`,
  );
  expect(rows).toHaveLength(1);
  await until(async () => {
    const { rows: done } = await pool.query(
      `select from pgboss.job where id = $1 and state = 'completed'`,
      [rows[0]?.id],
    );
    return done.length === 1;
  });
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

  const { rows: early } = await pool.query(
    `select from pgboss.job join "Delivery" on "jobId" = job.id where start_after < "nextTryAt"`,
  );
  expect(early).toHaveLength(0);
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

test("the next try and the next check go out no earlier than the app asked", async () => {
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
  "the next check of a paused route waits $waits seconds when the app asks for $asks",
  async ({ asks, waits, isAsked }) => {
    const app = apps.add();
    answerWith(app, refuse(429), refuse(429), refuse(429, asks));
    const owner = await openAccount(app);
    await runWorker(QUICK_PAUSE);
    await owner.post();
    await owner.paused();
    const usual = "We try again every minute.";
    const [fact = ""] = await owner.facts();
    if (isAsked) {
      expect(fact).toContain(
        `The app asked us to wait. We try again at ${inIndia(await owner.askedUntil(waits))}.`,
      );
      expect(fact).not.toContain(usual);
      // The wait is over, and the next check is on its way.
      const over = (await owner.askedUntil(waits)) + 1;
      const [later] = await at(over, owner.facts);
      expect(later).toMatch(/ We try again every (minute|5 minutes)\. /);
      expect(later).not.toContain("asked");
    } else {
      expect(fact).toContain(usual);
      expect(fact).not.toContain("asked");
    }
    await wakeCheck();
    expect(app.requests).toHaveLength(isAsked ? 3 : 4);
  },
);

test.each([
  { title: "", isBack: false },
  { title: ", also when it took an event since", isBack: true },
])(
  "no check sends an event before the time the app asked for with an earlier failure$title",
  async ({ isBack }) => {
    const app = apps.add();
    app.answer = ({ body }) => {
      if (body.toString() === "asked") return refuse(429, "600");
      return body.toString() === "good" ? { status: 200 } : refuse(500);
    };
    const owner = await openAccount(app);
    await runWorker(QUICK_PAUSE);
    await owner.post("asked");
    await until(async () => (await owner.askedUntil()) > Date.now());
    if (isBack) {
      await owner.post("good");
      await until(
        async () =>
          (await owner.events())[1]?.deliveries[0]?.state === "delivered",
      );
    }
    for (const body of ["1", "2", "3"].slice(isBack ? 0 : 1))
      await owner.post(body);
    await owner.paused();
    const { length } = app.requests;
    await wakeCheck();
    expect(app.requests).toHaveLength(length);
    expect((await owner.facts())[0]).toContain(
      `The app asked us to wait. We try again at ${inIndia(await owner.askedUntil())}.`,
    );
  },
);

test("every next try to the app waits as long as it asked, and a new event is tried at once", async () => {
  const app = apps.add();
  const seen = new Set<string>();
  app.answer = ({ body }) => {
    const text = body.toString();
    if (seen.has(text)) return { status: 200 };
    seen.add(text);
    return text === "asked" ? refuse(429, "6") : refuse(500);
  };
  const owner = await openAccount(app);
  await runWorker({
    secondsBetweenTries: [2, 2, 2, 1800],
    failuresInARowBeforePause: 10,
  });
  await owner.post("before");
  await until(() => app.requests.length === 1);
  await owner.post("asked");
  await until(async () => (await owner.askedUntil(6, 1)) > Date.now());
  const askedUntil = await owner.askedUntil(6, 1);
  await owner.post("new");
  await owner.finished();
  const sent = app.requests.map(({ body, at }) => ({
    body: body.toString(),
    at,
  }));
  expect(sent).toHaveLength(6);
  expect(sent.slice(0, 3).map(({ body }) => body)).toEqual([
    "before",
    "asked",
    "new",
  ]);
  expect(sent[2]?.at).toBeLessThan(askedUntil - 2_000);
  for (const { at } of sent.slice(3))
    expect(at).toBeGreaterThanOrEqual(askedUntil - CLOCK_SLACK_MS);
}, 30_000);

test.each([
  {
    title: "a 429 that asks us to wait",
    first: refuse(500),
    late: refuse(429, "600"),
    is: "rate limited",
    pace: /The app asked us to wait\. We try again at \d\d:\d\d\./,
    lastReply: "429 Too Many Requests",
  },
  {
    title: "a 500",
    first: refuse(429),
    late: refuse(500),
    is: "failing",
    pace: /We try again every minute\./,
    lastReply: "500 Internal Server Error",
  },
])(
  "$title that comes in after the pause counts for the next check and the words",
  async ({ first, late, is, pace, lastReply }) => {
    const app = apps.add();
    const { after, end } = openEnd();
    app.answer = ({ body }) =>
      body.toString() === "late" ? { ...late, after } : first;
    const owner = await openAccount(app);
    await runWorker({ ...QUICK_PAUSE, openTriesPerApp: 5 });
    await owner.post("late");
    await until(() => app.open === 1);
    await owner.post("other");
    await owner.paused();
    end();
    await until(
      async () =>
        (await owner.events())[0]?.deliveries[0]?.tries[0]?.outcome ===
        "failure",
    );
    const word = is === "failing" ? "Failing" : "Rate limited";
    expect((await owner.home()).sentence).toBe(`Orders app is ${is}.`);
    expect(await owner.line()).toContain(`Orders app is ${is}.`);
    expect(await owner.table()).toContain(`${word} since`);
    expect((await owner.facts())[0]).toMatch(pace);
    expect((await owner.facts())[1]).toContain(`Last reply: ${lastReply}.`);
    expect(await owner.panel()).toMatchObject({
      summary: expect.stringMatching(pace) as string,
      lastReply,
    });
    const page = await owner.wholePage();
    expect(page).toContain(`${word} since`);
    expect(page).toContain(`Last reply from the app: ${lastReply}`);
    expect(page).toContain(`${word} Stripe → Orders app`);
    const { subject, body } = await owner.lookAt(Date.now() + 2 * MINUTE);
    expect(subject).toContain(`Orders app is ${is}.`);
    expect(body).toContain(`Last reply from the app: ${lastReply}`);

    const { length } = app.requests;
    await wakeCheck();
    expect(app.requests).toHaveLength(is === "failing" ? length + 1 : length);
  },
  30_000,
);

test("after a Resume the words follow what the app answers since", async () => {
  const app = apps.add();
  app.answer = () => refuse(429);
  const owner = await openAccount(app);
  await runWorker({
    secondsBetweenTries: [1800, 1800, 1800, 1800],
    failuresInARowBeforePause: 2,
    openTriesPerApp: 5,
  });
  for (const body of ["1", "2"]) await owner.post(body);
  await owner.paused();
  const { after, end } = openEnd();
  app.answer = ({ body }) =>
    body.toString() === "1" ? refuse(500) : { status: 200, after };
  await owner.resume();
  await until(async () => {
    const [event] = await owner.events();
    return event?.deliveries[0]?.tries.at(-1)?.replyCode === 500;
  });
  const again = "Orders app was failing, and we are trying it again.";
  expect((await owner.home()).under).toBe(again);
  expect((await owner.panel())?.summary).toBe(again);
  expect(await owner.page()).toMatch(/^Failing since /);
  end();
});

test("a new URL ends the wait that the old one asked for", async () => {
  const [app, moved] = [apps.add(), apps.add()];
  app.answer = () => refuse(429, "600");
  const owner = await openAccount(app);
  await runWorker({
    ...QUICK_PAUSE,
    failuresInARowBeforePause: 1,
    secondsBetweenChecks: 3,
  });
  await owner.post();
  await owner.paused();
  await owner.moveTo(app.url);
  expect((await owner.facts())[0]).toContain("The app asked us to wait.");
  await owner.moveTo(moved.url);
  expect((await owner.facts())[0]).not.toContain("asked");
  // Back to the first one, which gets the next check at the usual time.
  app.answer = () => ({ status: 200 });
  await owner.moveTo(app.url);
  await owner.finished();
  expect(app.requests).toHaveLength(2);
  expect(moved.requests).toHaveLength(0);
}, 30_000);

test("a wait that the old URL asked for after the change does not count", async () => {
  const [app, moved] = [apps.add(), apps.add()];
  const { after, end } = openEnd();
  app.answer = () => ({ ...refuse(429, "600"), after });
  const owner = await openAccount(app);
  await runWorker({ ...QUICK_PAUSE, failuresInARowBeforePause: 1 });
  await owner.post();
  await until(() => app.open === 1);
  await owner.moveTo(moved.url);
  end();
  await until(async () => (await owner.routeTo(moved.url)).state === "paused");
  expect((await owner.facts())[0]).toContain("We try again every minute.");
  await owner.moveTo(app.url);
});

test("Try now and Resume send at once while the app has asked us to wait", async () => {
  const app = apps.add();
  app.answer = () => refuse(429, "600");
  const owner = await openAccount(app);
  await runWorker({ ...QUICK_PAUSE, failuresInARowBeforePause: 1 });
  await owner.post();
  await owner.paused();
  const asked = `The app asked us to wait. We try again at ${inIndia(await owner.askedUntil())}.`;
  expect((await owner.facts())[0]).toContain(asked);

  // It goes out, and the next check of our own still waits.
  app.answer = () => refuse(429);
  await tryNowOf(owner.accountId);
  await until(async () => (await owner.facts()).length === 3);
  expect(app.requests).toHaveLength(2);
  expect((await owner.facts())[0]).toContain(asked);
  await wakeCheck();
  expect(app.requests).toHaveLength(2);

  app.answer = () => ({ status: 200 });
  await owner.resume();
  await owner.finished();
  expect(app.requests).toHaveLength(3);
}, 30_000);

test.each([
  { button: "Resume", isPausedByUs: false },
  { button: "Send all", isPausedByUs: true },
])(
  "$button sends an event at once whose late reply asked us to wait",
  async ({ isPausedByUs }) => {
    const app = apps.add();
    const { after, end } = openEnd();
    app.answer = ({ body }) =>
      body.toString() === "late"
        ? { ...refuse(429, "600"), after }
        : refuse(500);
    const owner = await openAccount(app);
    await runWorker({ ...QUICK_PAUSE, failuresInARowBeforePause: 1 });
    await owner.post("late");
    await until(() => app.open === 1);
    await owner.pause();
    if (isPausedByUs) await owner.resume();
    end();
    await until(async () => {
      const [event] = await owner.events();
      return event?.deliveries[0]?.nextTryAt != null;
    });
    await owner.post("new");
    if (isPausedByUs) await owner.paused();

    app.answer = () => ({ status: 200 });
    await owner.resume();
    await owner.finished();
    const sent = app.requests.map(({ body }) => body.toString());
    expect(sent.filter((body) => body === "late")).toHaveLength(2);
    expect(sent.filter((body) => body === "new")).toHaveLength(
      isPausedByUs ? 2 : 1,
    );
  },
  30_000,
);

test("an event that failed gets its next tries although the app goes on asking us to wait with other events", async () => {
  const app = apps.add();
  const seen = new Set<string>();
  app.answer = ({ body }) => {
    const text = body.toString();
    if (text !== "first" && seen.has(text)) return { status: 200 };
    seen.add(text);
    return refuse(429, "2");
  };
  const owner = await openAccount(app);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 2],
    failuresInARowBeforePause: 1_000,
  });
  await owner.post("first");
  const first = async () => (await owner.events())[0]?.deliveries[0];
  // Each of the others asks again before the wait of the one before it is over.
  for (let other = 1; other <= 60; other += 1) {
    if ((await first())?.state === "stuck") break;
    await owner.post(String(other));
    await sleep(500);
  }
  expect(await first()).toMatchObject({ state: "stuck" });
  const sentAt = app.requests
    .filter(({ body }) => body.toString() === "first")
    .map(({ at }) => at);
  expect(sentAt).toHaveLength(5);
  for (const [index, at] of sentAt.slice(1).entries())
    expect(at - Number(sentAt[index])).toBeGreaterThanOrEqual(
      2_000 - CLOCK_SLACK_MS,
    );
  await owner.finished();
}, 75_000);

/** Presses Try now on the only app of the account. */
async function tryNowOf(accountId: string) {
  const { id } = await prisma.app.findFirstOrThrow({ where: { accountId } });
  await tryAppNow(prisma, queue, accountId, id);
}

test("with two senders the pages and the email tell when each of them is tried", async () => {
  const app = apps.add();
  app.answer = ({ body }) => {
    return body.toString() === "stripe" ? refuse(429, "600") : refuse(500);
  };
  const owner = await openAccount(app);
  const postFromShopify = await owner.addPoster("shopify");
  await runWorker({ ...QUICK_PAUSE, failuresInARowBeforePause: 1 });
  await owner.post("stripe");
  await owner.paused();
  const stripeAt = inIndia(await owner.askedUntil());
  await postFromShopify("other");
  await owner.paused(2);
  const oneWaits = `The app asked us to wait. We try Stripe again at ${stripeAt} and Shopify every minute.`;
  expect((await owner.home()).sentence).toBe("Orders app is failing.");
  expect((await owner.facts())[0]).toContain(oneWaits);
  expect((await owner.panel())?.summary).toContain(oneWaits);
  const { body } = await owner.lookAt(Date.now() + 2 * MINUTE);
  expect(body).toContain(`${oneWaits} When the app answers, `);
  const mixed = await owner.wholePage();
  expect(mixed).toContain(
    `Rate limited Stripe → Orders app The app asked us to wait. We try again at ${stripeAt}.`,
  );
  expect(mixed).toContain(
    "Failing Shopify → Orders app We try again every minute.",
  );
  expect(mixed).toContain("one waiting event from each failing sender to see");

  await owner.resume();
  app.answer = ({ body }) =>
    refuse(429, body.toString() === "stripe" ? "600" : "1200");
  await owner.paused(2);
  const [first, second] = [
    inIndia(await owner.askedUntil(600)),
    inIndia(await owner.askedUntil(1200, 1)),
  ];
  const bothWait = `The app asked us to wait. We try Stripe again at ${first} and Shopify at ${second}.`;
  expect((await owner.facts())[0]).toContain(bothWait);
  expect((await owner.panel())?.summary).toContain(bothWait);
  expect(await owner.wholePage()).toContain(
    "one waiting event from each rate limited sender to see",
  );
}, 30_000);

test("the status line names the sender that we stopped trying at a rate limited app", async () => {
  const app = apps.add();
  app.answer = () => refuse(429);
  const owner = await openAccount(app);
  const postFromShopify = await owner.addPoster("shopify");
  await runWorker({
    ...QUICK_PAUSE,
    failuresInARowBeforePause: 1,
    secondsBetweenChecks: 1,
    checkingStopsAfterSeconds: 5,
  });
  await owner.post();
  await until(async () =>
    (await owner.routesTo(app.url)).some((route) => route.checkingStoppedAt),
  );
  await postFromShopify();
  await until(
    async () =>
      (await owner.line()) ===
      "Orders app is rate limited and we stopped trying Stripe",
  );
}, 30_000);

test("several apps are called rate limited only when all of them are", async () => {
  const [app, other] = [apps.add(), apps.add()];
  app.answer = () => refuse(429);
  other.answer = () => refuse(500);
  const { accountId, post, routeTo } = await sendTo([app.url, other.url]);
  await runWorker({ ...QUICK_PAUSE, secondsBetweenChecks: 1 });
  await post();
  for (const { url } of [app, other])
    await until(async () => (await routeTo(url)).state === "paused");
  const line = async () => (await findStatusLine(prisma, accountId)).text;
  const sentence = async () =>
    (await findHome(prisma, accountId, ZONE)).sentence;
  // A 429 is a failure too.
  expect(await sentence()).toBe("2 apps are failing.");
  expect(await line()).toBe("2 apps are failing. Nothing needs you yet");
  other.answer = () => refuse(429);
  await until(async () => (await sentence()) === "2 apps are rate limited.");
  expect(await line()).toBe("2 apps are rate limited. Nothing needs you yet");
}, 30_000);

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
  expect(await owner.rows()).toContain("Rate limited Orders app");
  const page = await owner.wholePage();
  expect(page).toContain(`Rate limited since ${since}. ${asked}`);
  expect(page).toContain(
    `If it is still rate limited at ${dueAt}, we will email you.`,
  );
  expect(page).toContain(`Rate limited Stripe → Orders app ${asked}`);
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
  rules.secondsBetweenReminders = 20;
  const soon = await owner.lookAt(first + 2 * MINUTE);
  expect(soon.subject).toBe("[Action needed] Orders app is still rate limited");
  expect(soon.body).toContain(`${asked} When the app answers, `);
  rules.secondsBetweenReminders = secondsBetweenReminders;

  // It fails in another way, and the words follow.
  answerWith(app, refuse(500));
  await owner.tryNow();
  expect((await owner.home()).sentence).toBe("Orders app is failing.");
  const [failing, , pressed] = await owner.facts();
  expect(failing).toContain(`Failing since ${since}. ${asked}`);
  expect(pressed).toMatch(/Still failing\.$/);
  expect(await owner.line()).toBe(
    "Orders app is failing. Nothing needs you yet",
  );
  expect(await owner.table()).toContain(`Failing since ${since}`);
  expect(await owner.table()).toContain("1 waited, still failing");
  expect(await owner.table()).not.toContain("ate limited");
  expect(await owner.page()).toBe(`Failing since ${since}. ${asked}`);
  expect((await owner.panel())?.summary).toBe(
    `Failing since ${since}. ${asked}`,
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
  // Longer than we go on trying.
  app.answer = () => refuse(429, "600");
  const owner = await openAccount(app);
  await runWorker({
    ...QUICK_PAUSE,
    failuresInARowBeforePause: 1,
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

test("the wait of a test app can be picked only while its switch is on Rate limited", () => {
  const show = (position: string) =>
    textOf(
      createElement(TestAppSwitch, { appId: "", position, waitSeconds: 180 }),
    );
  const help =
    "The test app refuses events for this long, then accepts them again by itself.";
  expect(show("rate_limited")).toContain(
    `${help} 90 seconds 3 minutes 10 minutes`,
  );
  expect(show("failing")).toContain("Rate limited");
  expect(show("failing")).not.toContain(help);
});
