import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { saveTimeZone } from "database/account";
import { findApp } from "database/app";
import {
  pauseApp,
  resumeApp,
  turnRouteOff,
  updateApp,
} from "database/controls";
import { findFailingMessage, findMessages } from "database/message";
import { openQueue } from "database/open-queue";
import type { rules } from "database/rules";
import { afterAll, expect, test } from "vitest";
import {
  apps,
  databaseUrl,
  pool,
  prisma,
  resend,
  runWorker,
  sendTo,
  until,
} from "./event-path.ts";
import { PLAYED_API_KEY } from "./play-resend.ts";
import { NO_RESEND, startWorker } from "./start-worker.ts";

// As the dashboard has it.
const queue = openQueue(pool, "pgboss");
afterAll(() => queue.stop());

// A minute of the owner's wait takes 3 seconds here, and the look for due messages comes every second.
const WAIT_MS = 3_000;
const SHORT = {
  secondsBetweenTries: [1, 1, 1, 1],
  secondsBetweenChecks: 1,
  secondsPerMinuteOfWait: 3,
  secondsBetweenLooksForMessages: 1,
} satisfies Partial<typeof rules>;
// Nothing is on its way when a worker is killed, and no check changes what waits.
const NO_CHECKS = { ...SHORT, secondsBetweenChecks: 600 };
// Long enough for several looks.
const A_WHILE_MS = 4_000;

/** An account in India with one app, and what its owner can read and press. */
async function openAccount(url: string, minutesBeforeFailingMessage = 1) {
  const account = await sendTo([url]);
  const { accountId } = account;
  await saveTimeZone(prisma, accountId, "Asia/Kolkata");
  const { id: appId } = await prisma.app.findFirstOrThrow({
    where: { accountId },
  });
  const change = (settings: Parameters<typeof updateApp>[3]) =>
    updateApp(prisma, accountId, appId, settings);
  await change({ minutesBeforeFailingMessage });
  const page = async () => {
    const app = await findApp(prisma, accountId, appId);
    if (!app) throw new Error("There is no app");
    return app;
  };
  const press = [prisma, queue, accountId, appId] as const;
  return {
    ...account,
    appId,
    page,
    change,
    pause: () => pauseApp(...press),
    resume: () => resumeApp(...press),
    untick: async (sender: string) => {
      const route = (await page()).routes.find(
        (one) => one.sender.name === sender,
      );
      await turnRouteOff(...press, route?.senderId ?? "");
    },
    failingMessage: () => findFailingMessage(prisma, accountId, appId),
    outage: async () => {
      const [outage] = (await account.outagesOf(url)).last24Hours;
      if (!outage) throw new Error("There is no outage");
      return outage;
    },
    /** Waits until this many routes of the app are paused by us. */
    failing: (routes = 1) =>
      until(
        async () =>
          (await page()).routes.filter(({ state }) => state === "paused")
            .length === routes,
      ),
    isOver: () =>
      until(async () => (await account.outagesOf(url)).open === null),
    /** The subjects without their label, the oldest first. */
    told: async () =>
      (await account.messages())
        .map(({ subject }) =>
          subject.replace(/^\[(Action needed|Resolved)\] /, ""),
        )
        .toReversed(),
    lastMessage: async () => {
      const [message] = await account.messages();
      if (!message) throw new Error("There is no message");
      return message;
    },
  };
}

const FAILING = "Orders app is failing. 1 event is waiting";
const STILL_FAILING = "Orders app is still failing";
const STOPPED = expect.stringMatching(
  /^Orders app has failed for \d+ seconds and we have stopped trying$/,
) as string;
const WORKING_AGAIN = "Orders app is working again. 1 event delivered";

const DAYS = "Sunday Monday Tuesday Wednesday Thursday Friday Saturday".split(
  " ",
);

/** The time on a clock in India, 5 and a half hours ahead of UTC, with the day in front when it was not today. */
function inIndia(at: Date) {
  const [then, now] = [at, new Date()].map(
    (moment) => new Date(moment.getTime() + 5.5 * 60 * 60 * 1000),
  );
  if (!then || !now) throw new Error("There is no time");
  const time = then.toISOString().slice(11, 16);
  const isToday =
    then.toISOString().slice(0, 10) === now.toISOString().slice(0, 10);
  return isToday ? time : `${String(DAYS[then.getUTCDay()])} ${time}`;
}

/** The open outage of the app began earlier than it did, and so did the pause of its routes. */
const beginEarlier = async (appId: string, seconds: number) => {
  await pool.query(
    `with outage as (
       update "Outage" set "startedAt" = "startedAt" - $2 * interval '1 second',
         "pausedAt" = "pausedAt" - $2 * interval '1 second', "waitsFrom" = "waitsFrom" - $2 * interval '1 second'
       where "appId" = $1 and "endedAt" is null)
     update "Route" set "pausedAt" = "pausedAt" - $2 * interval '1 second' where "appId" = $1`,
    [appId, seconds],
  );
};

test("an app that fails for its wait gets one failing message, and one when it works again", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAccount(app.url);
  await runWorker(SHORT);
  await owner.post("1");
  await owner.failing();
  const { pausedAt } = await owner.outage();
  expect(await owner.failingMessage()).toMatchObject({ sentAt: null });
  await until(() => resend.sent.size === 1);
  await until(async () => (await owner.lastMessage()).outcome !== null);

  const failing = await owner.lastMessage();
  expect(failing).toMatchObject({
    kind: "failing",
    subject: `[Action needed] ${FAILING}`,
    outcome: "emailed",
    app: { id: owner.appId, name: "Orders app" },
  });
  expect((await owner.failingMessage())?.sentAt).toEqual(failing.createdAt);
  const waitedMs = Number(failing.createdAt) - Number(pausedAt);
  expect(waitedMs).toBeGreaterThanOrEqual(WAIT_MS);
  expect(waitedMs).toBeLessThan(WAIT_MS + 3_000);

  await sleep(A_WHILE_MS);
  expect(await owner.told()).toEqual([FAILING]);
  app.switch = "working";
  await until(() => resend.sent.size === 2);
  await sleep(A_WHILE_MS);
  expect(await owner.told()).toEqual([FAILING, WORKING_AGAIN]);
  expect(await owner.failingMessage()).toBeNull();
  expect(resend.asks).toMatchObject([
    {
      key: `${owner.appId}:failing:${(await owner.outage()).startedAt.toISOString()}`,
      email: {
        from: "Catchup <notify@alerts.trycatchup.cloud>",
        to: ["riya@shop.in"],
      },
    },
    { email: { subject: `[Resolved] ${WORKING_AGAIN}` } },
  ]);
}, 40_000);

test.each(["RESEND_API_KEY", "DASHBOARD_URL"])(
  "the worker does not start without %s",
  (name) => {
    const { status, stderr } = spawnSync(process.execPath, ["main.ts"], {
      cwd: join(import.meta.dirname, "..", "worker"),
      env: {
        ...process.env,
        DIRECT_URL: databaseUrl,
        RESEND_BASE_URL: NO_RESEND,
        RESEND_API_KEY: PLAYED_API_KEY,
        DASHBOARD_URL: "https://catchup.test",
        [name]: "",
      },
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(status).not.toBe(0);
    expect(stderr).toContain(`${name} is not set`);
  },
  15_000,
);

test("an account reads none of another account's messages", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAccount(app.url);
  const other = await openAccount(apps.add().url);
  await runWorker(SHORT);
  await owner.post();
  await until(async () => (await owner.told()).length === 1);
  expect(await owner.failingMessage()).not.toBeNull();
  expect(await findMessages(prisma, other.accountId)).toMatchObject({
    messages: [],
    total: 0,
  });
  expect(
    await findFailingMessage(prisma, other.accountId, owner.appId),
  ).toBeNull();
}, 30_000);

test("an outage that is over before the wait is up sends nothing, however often it happens", async () => {
  const app = apps.add();
  const owner = await openAccount(app.url, 5);
  await runWorker(SHORT);
  for (const body of ["1", "2"]) {
    app.switch = "failing";
    await owner.post(body);
    await owner.failing();
    app.switch = "working";
    await owner.finished();
    await owner.isOver();
  }
  // Longer than the wait.
  await sleep(5 * WAIT_MS);
  expect((await owner.outagesOf(app.url)).last24Hours).toHaveLength(2);
  expect(await owner.told()).toEqual([]);
  expect(resend.asks).toEqual([]);
}, 40_000);

test("two outages one after the other each send their own two messages", async () => {
  const app = apps.add();
  const failing = new Set(["from Stripe", "from Shopify"]);
  app.answer = ({ body }) => ({
    status: failing.has(body.toString()) ? 500 : 200,
  });
  const owner = await openAccount(app.url);
  const postFromShopify = await owner.addPoster("shopify");
  await runWorker({ ...SHORT, secondsBetweenTries: [12, 1, 1, 1] });
  // Refused once, and then it waits on a route that nothing else uses while the other one has its outage.
  await postFromShopify("from Shopify");
  await until(() => app.requests.length === 1);
  for (let sent = 0; sent < 3; sent += 1) await owner.post("from Stripe");
  await until(() => resend.sent.size === 1);
  failing.delete("from Stripe");
  await until(() => resend.sent.size === 2);

  await owner.failing();
  await until(() => resend.sent.size === 3);
  failing.clear();
  await until(() => resend.sent.size === 4);
  await sleep(A_WHILE_MS);
  expect(await owner.told()).toEqual([
    "Orders app is failing. 3 events are waiting",
    "Orders app is working again. All 3 events delivered",
    FAILING,
    WORKING_AGAIN,
  ]);
}, 60_000);

test("an app that fails again before everything is delivered sends nothing new", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAccount(app.url);
  await runWorker({ ...SHORT, openTriesPerApp: 1 });
  for (const body of ["1", "2", "3", "4"]) await owner.post(body);
  await until(() => resend.sent.size === 1);
  app.answer = ({ body }) => ({ status: body.toString() === "1" ? 200 : 500 });
  await until(async () => (await owner.outage()).delivered === 1);
  await until(
    async () => ((await owner.page()).routes[0]?.pauseNumber ?? 0) >= 2,
  );
  await sleep(WAIT_MS + A_WHILE_MS);
  expect(await owner.told()).toEqual([
    "Orders app is failing. 4 events are waiting",
  ]);
  app.answer = () => ({ status: 200 });
  await until(() => resend.sent.size === 2);
  expect((await owner.told()).at(-1)).toBe(
    "Orders app is working again. All 4 events delivered",
  );
}, 60_000);

test("two senders failing for one app are one message that names both, and two apps are two messages", async () => {
  const [app, other] = [apps.add(), apps.add()];
  app.switch = "failing";
  other.switch = "failing";
  const owner = await sendTo([app.url, other.url]);
  const postFromShopify = await owner.addPoster("shopify");
  await prisma.app.updateMany({ data: { minutesBeforeFailingMessage: 1 } });
  await runWorker(NO_CHECKS);
  await owner.post("1");
  for (const body of ["2", "3"]) await postFromShopify(body);
  await until(() => resend.sent.size === 2);
  await sleep(A_WHILE_MS);

  const messages = await owner.messages();
  expect(messages).toHaveLength(2);
  expect(new Set(messages.map((message) => message.app.id)).size).toBe(2);
  for (const { subject, body } of messages) {
    expect(subject).toBe(
      "[Action needed] Orders app is failing. 3 events are waiting",
    );
    expect(body).toContain(
      "3 events are waiting: 2 from Shopify, 1 from Stripe.",
    );
  }
}, 30_000);

test("a message names only the sender whose events fail while another one gets through", async () => {
  const app = apps.add();
  app.answer = ({ body }) => ({
    status: body.toString() === "from Shopify" ? 200 : 500,
  });
  const owner = await openAccount(app.url);
  const postFromShopify = await owner.addPoster("shopify");
  await runWorker(NO_CHECKS);
  await owner.post("from Stripe");
  await postFromShopify("from Shopify");
  await until(() => resend.sent.size === 1);
  const { body } = await owner.lastMessage();
  const { startedAt } = await owner.outage();
  expect(body).toContain(
    `Orders app has failed every delivery from Stripe since ${inIndia(startedAt)}, for `,
  );
  expect(body).toContain("1 event is waiting: 1 from Stripe.");
}, 30_000);

test("changing the wait while the app is failing counts from when the failing began", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAccount(app.url, 30);
  await runWorker(SHORT);
  await owner.post();
  await owner.failing();
  const { pausedAt } = await owner.outage();
  // What the page says is worked out here, where a minute has its 60 seconds.
  expect(Number((await owner.failingMessage())?.dueAt)).toBe(
    Number(pausedAt) + 30 * 60_000,
  );
  await sleep(WAIT_MS + A_WHILE_MS);
  expect(await owner.told()).toEqual([]);

  await owner.change({ minutesBeforeFailingMessage: 1 });
  const changedAt = Date.now();
  expect(Number((await owner.failingMessage())?.dueAt)).toBe(
    Number(pausedAt) + 60_000,
  );
  await until(() => resend.sent.size === 1);
  // At the next look, and not after another wait.
  expect(Date.now() - changedAt).toBeLessThan(WAIT_MS);
  expect(await owner.told()).toEqual([FAILING]);
}, 30_000);

test("a long outage sends a reminder a day after the first message, one when we stop trying, and nothing more until Resume", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAccount(app.url);
  await runWorker({
    ...SHORT,
    secondsBetweenReminders: 6,
    checkingStopsAfterSeconds: 11,
  });
  await owner.post();
  await until(async () => (await owner.told()).length === 2, 20_000);
  const [reminder, failing] = await owner.messages();
  const apartMs = Number(reminder?.createdAt) - Number(failing?.createdAt);
  expect(apartMs).toBeGreaterThanOrEqual(6_000);
  expect(apartMs).toBeLessThan(6_000 + 3_000);
  await until(async () => (await owner.told()).length === 3, 20_000);
  await sleep(6_000 + A_WHILE_MS);
  expect(await owner.told()).toEqual([FAILING, STILL_FAILING, STOPPED]);

  // It is still broken, so its wait starts again.
  await owner.resume();
  const resumedAt = Date.now();
  await until(async () => (await owner.told()).length === 4);
  expect(Date.now() - resumedAt).toBeGreaterThanOrEqual(WAIT_MS);
  app.switch = "working";
  await until(async () => (await owner.told()).length === 5);
  await sleep(A_WHILE_MS);
  expect(await owner.told()).toEqual([
    FAILING,
    STILL_FAILING,
    STOPPED,
    FAILING,
    WORKING_AGAIN,
  ]);
}, 80_000);

test("an app that works when its owner resumes it after we stopped trying gets the working again message", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAccount(app.url);
  await runWorker({ ...SHORT, checkingStopsAfterSeconds: 5 });
  await owner.post();
  await until(async () => (await owner.told()).length === 2);
  app.switch = "working";
  await owner.resume();
  await until(async () => (await owner.told()).length === 3);
  expect(await owner.told()).toEqual([FAILING, STOPPED, WORKING_AGAIN]);
}, 40_000);

test("the first stuck event sends a message at once, and more of them send one a day later with the count", async () => {
  const app = apps.add();
  app.answer = ({ body }) => ({
    status: body.toString() === "bad" ? 422 : 200,
    body: "No such order.",
  });
  const owner = await openAccount(app.url);
  await runWorker({
    ...SHORT,
    failuresInARowBeforePause: 100,
    secondsBetweenStuckMessages: 12,
  });
  await owner.post("bad");
  await until(async () => (await owner.page()).stuck === 1);
  const stuckAt = Date.now();
  await until(() => resend.sent.size === 1);
  expect(Date.now() - stuckAt).toBeLessThan(3_000);
  const first = await owner.lastMessage();
  expect(first).toMatchObject({
    kind: "stuck_events",
    subject: "[Action needed] 1 event to Orders app is stuck",
    body: `1 event to Orders app failed 5 times and we stopped trying. More events may get stuck after this one. We will not message you about them again for 24 hours. See the current list here.

Last reply from the app: 422 Unprocessable Entity, No such order.

The event is saved. Re-send it in Catchup when the app is ready.

Open Orders app in Catchup`,
  });

  for (const body of ["bad", "good", "bad"]) await owner.post(body);
  await until(async () => (await owner.page()).stuck === 3);
  expect(await owner.messages()).toHaveLength(1);
  await until(() => resend.sent.size === 2);
  const second = await owner.lastMessage();
  expect(
    Number(second.createdAt) - Number(first.createdAt),
  ).toBeGreaterThanOrEqual(12_000);
  expect(second.subject).toBe(
    "[Action needed] 3 events to Orders app are stuck",
  );
  expect(second.body).toMatch(
    /^3 events to Orders app are stuck\. Each failed 5 times and we stopped trying\. /,
  );
  // No new one got stuck in the next day.
  await sleep(12_000 + A_WHILE_MS);
  expect(await owner.messages()).toHaveLength(2);
}, 60_000);

test("stuck events that the working again message tells about are that day's stuck events message", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAccount(app.url);
  await runWorker({ ...SHORT, failuresInARowBeforePause: 6 });
  for (const body of ["1", "bad", "3"]) await owner.post(body);
  await until(() => resend.sent.size === 1);
  app.answer = ({ body }) => ({
    status: body.toString() === "bad" ? 500 : 200,
  });
  await until(() => resend.sent.size === 2);
  await sleep(A_WHILE_MS);
  expect(await owner.told()).toEqual([
    "Orders app is failing. 3 events are waiting",
    "Orders app is working again. 2 delivered, 1 is stuck",
  ]);
  const { body } = await owner.lastMessage();
  const { events } = await owner.outage();
  const since = Math.min(
    ...events.flatMap(({ delivery }) =>
      delivery.state === "delivered" ? Number(delivery.finishedAt) : [],
    ),
  );
  expect(body).toBe(
    `Orders app is working again since ${inIndia(new Date(since))}. 2 delivered, 1 is stuck.

The stuck event failed 5 times and we stopped trying. Re-send it in Catchup when the app is ready.

Open Orders app in Catchup`,
  );
}, 40_000);

test("turning off the only sender that fails ends the outage and does not say that the app works again", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAccount(app.url);
  await runWorker(NO_CHECKS);
  await owner.post();
  await until(() => resend.sent.size === 1);
  await owner.untick("Stripe");
  await owner.isOver();
  await sleep(A_WHILE_MS);
  expect(await owner.told()).toEqual([FAILING]);
}, 30_000);

test("an app that its owner paused gets a reminder after an hour and then once a day, until Resume", async () => {
  const app = apps.add();
  const owner = await openAccount(app.url);
  const postFromShopify = await owner.addPoster("shopify");
  await runWorker({
    ...SHORT,
    ownerPauseMessageAfterSeconds: 4,
    secondsBetweenReminders: 6,
  });
  await owner.pause();
  await owner.post("1");
  await owner.resume();
  await sleep(4_000 + A_WHILE_MS);
  expect(await owner.told()).toEqual([]);

  await owner.pause();
  const { since: pausedAt } = await owner.page();
  for (const body of ["2", "3"]) await owner.post(body);
  await postFromShopify("4");
  await until(async () => (await owner.told()).length === 1);
  const first = await owner.lastMessage();
  const waitedMs = Number(first.createdAt) - Number(pausedAt);
  expect(waitedMs).toBeGreaterThanOrEqual(4_000);
  expect(waitedMs).toBeLessThan(4_000 + 3_000);
  expect(first).toMatchObject({
    kind: "paused_by_owner",
    subject: "[Action needed] You paused Orders app and it is still paused",
    body: `You paused Orders app at ${inIndia(pausedAt ?? new Date(0))} and it is still paused. 3 events are waiting. Press Resume to send them.

That is 2 from Stripe, 1 from Shopify.
New events are saved, and we send nothing to Orders app until you press Resume.

Open Orders app in Catchup`,
  });
  await until(async () => (await owner.told()).length === 2);
  const second = await owner.lastMessage();
  const apartMs = Number(second.createdAt) - Number(pausedAt) - 4_000;
  expect(apartMs).toBeGreaterThanOrEqual(6_000);
  expect(apartMs).toBeLessThan(6_000 + 3_000);

  await owner.resume();
  await owner.finished();
  await sleep(6_000 + A_WHILE_MS);
  expect(await owner.told()).toHaveLength(2);
}, 60_000);

test("when the owner pauses an app she was told is failing, the reminders of the pause take over", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAccount(app.url);
  await runWorker({
    ...SHORT,
    secondsBetweenChecks: 600,
    ownerPauseMessageAfterSeconds: 2,
    secondsBetweenReminders: 6,
  });
  await owner.post();
  await until(() => resend.sent.size === 1);
  await owner.pause();
  expect(await owner.failingMessage()).toBeNull();
  await until(async () => (await owner.told()).length === 3);
  const PAUSED = "You paused Orders app and it is still paused";
  expect(await owner.told()).toEqual([FAILING, PAUSED, PAUSED]);
  app.switch = "working";
  await owner.resume();
  await until(async () => (await owner.told()).length === 4);
  expect((await owner.told()).at(-1)).toBe(WORKING_AGAIN);
}, 40_000);

test("the 20th email in 24 hours says it is the last one, and the 21st message is not emailed until the count starts again", async () => {
  const all = Array.from({ length: 21 }, () => apps.add());
  for (const app of all) app.switch = "failing";
  const { accountId, post } = await sendTo(all.map(({ url }) => url));
  await prisma.app.updateMany({ data: { minutesBeforeFailingMessage: 1 } });
  await runWorker({ ...SHORT, emailCountStartsAgainAfterSeconds: 25 });
  await post();
  const read = () => findMessages(prisma, accountId);
  await until(async () => (await read()).total === 21, 25_000);
  await until(() => resend.sent.size === 20);
  await sleep(A_WHILE_MS);

  const { messages, emailsStartAgainAt } = await read();
  const last =
    "This is the last email today. Further messages are in the product.";
  const oldestFirst = messages.toReversed();
  expect(oldestFirst.map(({ body }) => body.includes(last))).toEqual(
    all.map((_, index) => index === 19),
  );
  expect(oldestFirst.map(({ outcome }) => outcome)).toEqual(
    all.map((_, index) => (index < 20 ? "emailed" : "limit_reached")),
  );
  expect(resend.asks).toHaveLength(20);
  // Worked out here, where the count lasts its 24 hours.
  expect(Number(emailsStartAgainAt) - Number(oldestFirst[0]?.createdAt)).toBe(
    24 * 60 * 60 * 1000,
  );

  await sleep(25_000);
  for (const app of all) app.switch = "working";
  await until(async () => (await read()).total === 42);
  await until(() => resend.sent.size === 40);
}, 90_000);

test("an account with no real inbox gets every message in the product, and Resend is asked nothing", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAccount(app.url);
  await prisma.account.update({
    where: { id: owner.accountId },
    data: { hasRealInbox: false },
  });
  await runWorker(SHORT);
  await owner.post();
  await until(async () => (await owner.told()).length === 1);
  expect(await owner.lastMessage()).toMatchObject({
    outcome: "no_real_inbox",
    body: expect.stringContaining(
      "We will post a message here when it is working again.",
    ) as string,
  });
  app.switch = "working";
  await until(async () => (await owner.told()).length === 2);
  expect(await owner.lastMessage()).toMatchObject({ outcome: "no_real_inbox" });
  await sleep(A_WHILE_MS);
  expect(resend.asks).toEqual([]);
}, 30_000);

test("two workers that find the same message at the same time store it once and ask Resend once", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAccount(app.url);
  resend.answersAfterMs = 3_000;
  // The second worker looks while the first one is still saving, and again while Resend is still answering.
  await pool.query(`
    create function slow_message() returns trigger language plpgsql as $$ begin perform pg_sleep(2.5); return new; end $$;
    create trigger slow before insert on "Message" for each row execute function slow_message()`);
  const saves = async () => {
    const { rows } = await pool.query<{ n: number }>(
      `select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query like '%"Account"%'`,
    );
    return rows[0]?.n ?? 0;
  };
  await runWorker(NO_CHECKS);
  const second = await startWorker(databaseUrl, NO_CHECKS, resend.url);
  try {
    await owner.post();
    // One waits for the other, so both found it.
    await until(async () => (await saves()) > 0);
    await until(() => resend.asks.length > 0);
    await sleep(3_000 + A_WHILE_MS);
  } finally {
    await second.stop();
    await pool.query("drop function slow_message cascade");
  }
  expect(await owner.messages()).toHaveLength(1);
  expect(resend.asks).toHaveLength(1);
}, 40_000);

test("a worker that dies after Resend took the email and before that was saved asks again with the same key and words", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAccount(app.url);
  resend.answersAfterMs = 60_000;
  const first = await runWorker(NO_CHECKS);
  await owner.post("1");
  await until(() => resend.asks.length === 1);
  await first.kill();
  expect(await owner.lastMessage()).toMatchObject({ outcome: null });

  // One more is waiting by now, and Resend refuses the same key with other words.
  await owner.post("2");
  resend.answersAfterMs = 0;
  await runWorker({ ...NO_CHECKS, askResendAgainAfterSeconds: 2 });
  await until(async () => (await owner.lastMessage()).outcome === "emailed");
  await sleep(A_WHILE_MS);
  expect(resend.asks).toHaveLength(2);
  expect(resend.asks[1]).toMatchObject({
    key: resend.asks[0]?.key,
    email: resend.asks[0]?.email,
  });
  expect(resend.sent.size).toBe(1);
  expect(await owner.told()).toEqual([FAILING]);
}, 40_000);

test("an email that Resend refuses is kept as not emailed with the reason, and the next one is asked for", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAccount(app.url);
  const message = "You have exceeded your daily email sending quota.";
  resend.answer = () => ({
    status: 429,
    body: { statusCode: 429, name: "daily_quota_exceeded", message },
  });
  await runWorker({ ...SHORT, askResendAgainAfterSeconds: 1 });
  await owner.post();
  await until(() => resend.asks.length === 1);
  await sleep(A_WHILE_MS);
  expect(resend.asks).toHaveLength(1);
  expect(await owner.messages()).toMatchObject([
    { kind: "failing", outcome: "refused", refusal: message },
  ]);
  resend.answer = undefined;
  app.switch = "working";
  await until(() => resend.sent.size === 1);
  expect(await owner.told()).toEqual([FAILING, WORKING_AGAIN]);
}, 30_000);

test.each([
  [500, "application_error"],
  [429, "rate_limit_exceeded"],
])(
  "after an answer of %i %s Resend is asked again for the same email",
  async (status, name) => {
    const app = apps.add();
    app.switch = "failing";
    const owner = await openAccount(app.url);
    resend.answer = () =>
      resend.asks.length < 3
        ? { status, body: { statusCode: status, name, message: "Not now" } }
        : undefined;
    await runWorker({ ...NO_CHECKS, askResendAgainAfterSeconds: 1 });
    await owner.post();
    await until(() => resend.sent.size === 1);
    await until(async () => (await owner.lastMessage()).outcome === "emailed");
    expect(resend.asks).toHaveLength(3);
    expect(new Set(resend.asks.map(({ key }) => key)).size).toBe(1);
  },
  30_000,
);

test("the messages of an outage say in the decided words what is true at that moment, in the owner's time zone", async () => {
  const app = apps.add();
  app.switch = "too slow";
  const owner = await openAccount(app.url, 30);
  const posters = {
    shopify: await owner.addPoster("shopify"),
    github: await owner.addPoster("github"),
  };
  // The real times, up to the wait of 30 minutes and the checks of every 5 minutes after it.
  await runWorker({
    secondsBetweenLooksForMessages: 1,
    openTriesPerApp: 14,
    secondsBetweenReminders: 5,
  });
  for (let sent = 0; sent < 6; sent += 1) await owner.post();
  for (let sent = 0; sent < 5; sent += 1) await posters.shopify();
  for (let sent = 0; sent < 3; sent += 1) await posters.github();
  await until(async () => (await owner.page()).routes.length === 3);
  await until(async () => (await owner.outage()).waited === 14, 25_000);
  await until(() => app.open === 0);
  await owner.failing(3);
  await beginEarlier(owner.appId, 30 * 60);
  await until(() => resend.sent.size === 1);
  const { startedAt } = await owner.outage();
  expect(await owner.lastMessage()).toMatchObject({
    subject: "[Action needed] Orders app is failing. 14 events are waiting",
    body: `Orders app has failed every delivery since ${inIndia(startedAt)}, for 30 minutes now.

14 events are waiting: 6 from Stripe, 5 from Shopify, 3 from GitHub.
Last reply from the app: no answer within 10 seconds.

We are still trying every 5 minutes. When the app answers, we will send everything that is waiting. You do not need to re-send anything.

We will email you when it is working again.

Open Orders app in Catchup`,
  });
  const [ask] = resend.asks;
  expect(ask?.email.text).toMatch(
    new RegExp(
      `Open Orders app in Catchup: https://catchup.test/apps/${owner.appId}$`,
    ),
  );
  expect(ask?.email.html).toContain(
    `<a href="https://catchup.test/apps/${owner.appId}">Open Orders app in Catchup</a>`,
  );

  await until(() => resend.sent.size === 2);
  expect((await owner.lastMessage()).body).toBe(
    `Orders app is still failing, since ${inIndia(startedAt)}. 14 events are waiting.

That is 6 from Stripe, 5 from Shopify, 3 from GitHub.
Last reply from the app: no answer within 10 seconds.

We are still trying every 5 minutes. When the app answers, we will send everything that is waiting. You do not need to re-send anything.

We will email you when it is working again.

Open Orders app in Catchup`,
  );

  app.switch = "working";
  await owner.resume();
  await owner.isOver();
  await until(async () => (await owner.lastMessage()).kind === "working_again");
  const { events } = await owner.outage();
  const since = Math.min(
    ...events.map(({ delivery }) => Number(delivery.finishedAt)),
  );
  expect(await owner.lastMessage()).toMatchObject({
    subject: "[Resolved] Orders app is working again. All 14 events delivered",
    body: `Orders app is working again since ${inIndia(new Date(since))}. All 14 waiting events were delivered. Nothing needs you.

Open Orders app in Catchup`,
  });
  await until(() => resend.asks.length === resend.sent.size);
}, 90_000);

test("the message after 3 days says so in the decided words", async () => {
  const app = apps.add();
  app.answer = () => ({ status: 503, body: "<html>Busy</html>" });
  const owner = await openAccount(app.url);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 2,
    secondsBetweenLaterChecks: 2,
    secondsBetweenLooksForMessages: 1,
  });
  for (const body of ["1", "2"]) await owner.post(body);
  await owner.failing();
  await beginEarlier(owner.appId, 3 * 24 * 60 * 60);
  await until(
    async () => (await owner.lastMessage()).kind === "stopped_trying",
  );
  expect(await owner.lastMessage()).toMatchObject({
    subject:
      "[Action needed] Orders app has failed for 3 days and we have stopped trying",
    body: `Orders app has failed for 3 days and we have stopped trying. 2 events are saved. Press Resume when the app is fixed.

That is 2 from Stripe.
Last reply from the app: 503 Service Unavailable.

New events are still saved. When you press Resume, we will send everything that is saved.

Open Orders app in Catchup`,
  });
}, 30_000);
