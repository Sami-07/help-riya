import { exec } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { addApp, addTestApp } from "database/account";
import { findApp } from "database/app";
import { createPrisma } from "database/client";
import {
  pauseApp,
  resumeApp,
  tryAppNow,
  turnRouteOff,
  turnRouteOn,
  updateApp,
} from "database/controls";
import { openQueue } from "database/open-queue";
import { findOutages } from "database/outage";
import { countResendable, resendCounted } from "database/resend";
import { rules } from "database/rules";
import pg from "pg";
import { afterAll, expect, onTestFinished, test, vi } from "vitest";
import {
  countStuckToResend,
  isSendingAgain,
  tellButtons,
  tellResume,
  tellState,
  tellStoppedTrying,
} from "../dashboard/lib/app-status.ts";
import { when } from "../dashboard/lib/time.ts";
import {
  apps,
  CLOCK_SLACK_MS,
  databaseUrl,
  openJobs,
  pool,
  prisma,
  runWorker,
  sendTo,
  until,
} from "./event-path.ts";

// As the dashboard has it.
const queue = openQueue(pool, "pgboss");
afterAll(() => queue.stop());

const DAY_MS = 24 * 60 * 60_000;

/** Runs this as if it were that time for the dashboard. */
async function whenItIs<T>(time: number, run: () => Promise<T>) {
  vi.useFakeTimers({ toFake: ["Date"], now: time });
  try {
    return await run();
  } finally {
    vi.useRealTimers();
  }
}

const bodies = (requests: { body: Buffer }[]) =>
  requests.map(({ body }) => body.toString());

/** An account with one app at each URL, and what its owner can read and press on the page of the first one. */
async function openAppPage(...urls: string[]) {
  const account = await sendTo(urls);
  const { accountId } = account;
  const [first] = await prisma.app.findMany({
    where: { accountId },
    orderBy: { id: "asc" },
    select: { id: true },
  });
  const appId = first?.id ?? "";
  const page = async () => {
    const app = await findApp(prisma, accountId, appId);
    if (!app) throw new Error("There is no app");
    return app;
  };
  const press = [prisma, queue, accountId, appId] as const;
  const firstSender = async () => (await page()).routes[0]?.senderId ?? "";
  return {
    ...account,
    appId,
    page,
    pause: () => pauseApp(...press),
    resume: () => resumeApp(...press),
    change: (settings: Parameters<typeof updateApp>[3]) =>
      updateApp(prisma, accountId, appId, settings),
    tryNow: () => tryAppNow(...press),
    /** The checkbox of the first sender. */
    untick: async () =>
      turnRouteOff(prisma, queue, accountId, appId, await firstSender()),
    tick: async () =>
      turnRouteOn(prisma, queue, accountId, appId, await firstSender()),
    /** Waits until the app is Failing. */
    failing: () => until(async () => (await page()).state === "failing"),
  };
}

test("an app paused by its owner gets nothing, and on Resume everything held goes out oldest first", async () => {
  const [app, other] = [apps.add(), apps.add()];
  const owner = await openAppPage(app.url, other.url);
  await runWorker({ openTriesPerApp: 1 });
  await owner.post("before");
  await until(() => app.requests.length === 1 && other.requests.length === 1);

  await owner.pause();
  for (const body of ["1", "2", "3", "4"]) await owner.post(body);
  // The other app is not held up.
  await until(() => other.requests.length === 5);
  await sleep(1_000);
  expect(app.requests).toHaveLength(1);
  expect(await owner.page()).toMatchObject({
    state: "paused_by_owner",
    since: expect.any(Date) as Date,
    waiting: 4,
    stuck: 0,
    routes: [{ state: "sending", held: 4 }],
  });

  for (const { receivedAt, deliveries } of await owner.events()) {
    const [, atOther] = deliveries;
    const startedAt = atOther?.tries[0]?.startedAt.getTime() ?? Infinity;
    expect(startedAt - receivedAt.getTime()).toBeLessThan(500 + CLOCK_SLACK_MS);
  }

  await owner.resume();
  await owner.finished();
  expect(bodies(app.requests)).toEqual(["before", "1", "2", "3", "4"]);
  await expect.poll(owner.page).toMatchObject({
    state: "working",
    since: null,
    waiting: 0,
    lastReply: { outcome: "success", replyCode: 200 },
  });
});

test("an event that arrives while Resume is being saved goes out after the held ones", async () => {
  const app = apps.add();
  const owner = await openAppPage(app.url);
  await runWorker({ openTriesPerApp: 2 });
  await owner.pause();
  for (const body of ["1", "2", "3", "4", "5"]) await owner.post(body);
  await until(async () => (await openJobs()).length === 0);

  // The save of Resume stops here, with the route locked, until the new event's job waits for that lock.
  await pool.query(`
    create function wait() returns trigger language plpgsql as $$
      begin perform pg_advisory_xact_lock_shared(1); return new; end $$;
    create trigger wait before insert on "OwnerRestart" for each row execute function wait()`);
  const holder = await pool.connect();
  try {
    await holder.query("select pg_advisory_lock(1)");
    const waitingFor = async (query: string) => {
      const { rowCount } = await pool.query(
        "select from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query ilike $1",
        [query],
      );
      return rowCount === 1;
    };
    const resumed = owner.resume();
    await until(() => waitingFor('insert%"OwnerRestart"%'));
    await owner.post("new");
    await until(() => waitingFor('%"Route"%for no key update'));
    await holder.query("select pg_advisory_unlock(1)");
    await resumed;
    await owner.finished();

    // Two are open at a time, so the last two may reach the app in either order.
    const sent = bodies(app.requests);
    expect(sent).toHaveLength(6);
    expect(sent.slice(-2)).toContain("new");
  } finally {
    holder.release(true);
    await pool.query("drop function wait cascade");
  }
});

test("each pause by the owner leaves a row with its start and its end, however often a button is pressed", async () => {
  const owner = await openAppPage(apps.add().url);
  const pauses = () =>
    prisma.ownerPause.findMany({
      where: { appId: owner.appId },
      orderBy: { startedAt: "asc" },
      select: { startedAt: true, endedAt: true },
    });
  await Promise.all([owner.pause(), owner.pause()]);
  const { since } = await owner.page();
  expect(await pauses()).toEqual([{ startedAt: since, endedAt: null }]);

  await owner.resume();
  await owner.resume();
  const [first] = await pauses();
  expect(first).toEqual({
    startedAt: since,
    endedAt: expect.any(Date) as Date,
  });
  await owner.pause();
  expect(await pauses()).toEqual([
    first,
    { startedAt: (await owner.page()).since, endedAt: null },
  ]);
  await owner.resume();
});

test("Resume and Try now leave behind when they were pressed, unless the press changed nothing", async () => {
  const [app, other] = [apps.add(), apps.add()];
  app.switch = "failing";
  const owner = await openAppPage(app.url, other.url);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 600,
  });
  const restarts = () =>
    prisma.ownerRestart.findMany({
      orderBy: { at: "asc" },
      select: { appId: true, button: true, at: true },
    });
  // Nothing to resume or to try on an app that is Working.
  await owner.resume();
  await owner.tryNow();
  expect(await restarts()).toEqual([]);

  await owner.post();
  await owner.failing();
  app.answer = () => ({ status: 500, afterMs: 3_000 });
  const triedFrom = new Date();
  await owner.tryNow();
  const triedTo = new Date();
  await until(() => app.requests.length === 4);
  // Pressed again while the check is on its way.
  await owner.tryNow();
  await until(
    async () => (await owner.page()).routes[0]?.isBeingChecked === false,
  );
  const resumedFrom = new Date();
  await owner.resume();
  const resumedTo = new Date();

  // Resume after a pause by hand.
  await owner.pause();
  await owner.tryNow();
  await owner.resume();

  const { appId } = owner;
  const saved = await restarts();
  expect(saved).toMatchObject([
    { appId, button: "try_now" },
    { appId, button: "resume" },
    { appId, button: "resume" },
  ]);
  const [tried, resumed] = saved.map(({ at }) => at.getTime());
  expect(tried).toBeGreaterThanOrEqual(triedFrom.getTime());
  expect(tried).toBeLessThanOrEqual(triedTo.getTime());
  expect(resumed).toBeGreaterThanOrEqual(resumedFrom.getTime());
  expect(resumed).toBeLessThanOrEqual(resumedTo.getTime());
  app.answer = undefined;
  app.switch = "working";
  await owner.finished();
}, 25_000);

test("a failing app that its owner pauses is not checked, and Resume sends again, to be paused by us when it is still broken", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAppPage(app.url);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 2,
    openTriesPerApp: 1,
  });
  await owner.post("1");
  await owner.failing();
  const [firstTry] = (await owner.onlyDelivery()).delivery.tries;
  expect(await owner.page()).toMatchObject({
    state: "failing",
    since: firstTry?.startedAt,
    waiting: 1,
    lastReply: { replyCode: 500, replyText: "Something broke" },
  });
  expect(tellResume(await owner.page())).toBe("Send all");
  expect(tellButtons(await owner.page())).toBe(
    "Try now sends one waiting event to see if the app works again. Send all sends every waiting event now. Pause stops everything we send to this app until you resume.",
  );
  await owner.pause();
  for (const body of ["2", "3", "4"]) await owner.post(body);
  await sleep(3_000);
  expect(app.requests).toHaveLength(3);
  expect((await owner.page()).state).toBe("paused_by_owner");
  expect(tellResume(await owner.page())).toBe("Resume and send 4");

  await owner.resume();
  await until(async () => (await owner.page()).routes[0]?.pauseNumber === 3);
  expect(bodies(app.requests.slice(3, 6))).toEqual(["1", "2", "3"]);
  expect(await owner.page()).toMatchObject({ state: "failing", waiting: 4 });

  const triesLeftOfOldest = async () =>
    (
      await prisma.delivery.findFirstOrThrow({
        where: { appId: owner.appId },
        orderBy: { number: "asc" },
      })
    ).triesLeft;
  expect(await triesLeftOfOldest()).toBe(4);
  app.switch = "slow";
  await owner.resume();
  await until(() => app.requests.length === 7);
  // Five new ones, and the first of them is on its way.
  expect(await triesLeftOfOldest()).toBe(4);
  await owner.finished();
  expect((await owner.page()).state).toBe("working");
});

test("the page counts the stuck events of each sender, and what arrived and was delivered in the last 24 hours", async () => {
  const app = apps.add();
  app.answer = ({ body }) => ({
    status: body.toString() === "refused" ? 500 : 200,
  });
  const owner = await openAppPage(app.url);
  const postFromShopify = await owner.addPoster("shopify");
  await runWorker({
    secondsBetweenTries: [0, 0, 0, 0],
    failuresInARowBeforePause: 10,
  });
  const last24Hours = async () => (await owner.page()).last24Hours;
  expect(await last24Hours()).toEqual({
    arrived: 0,
    delivered: 0,
    hasFailedTry: false,
  });

  await owner.post("a day before the others");
  await sleep(50);
  const othersFrom = Date.now();
  await owner.post("refused");
  for (const body of ["1", "2", "3"]) await postFromShopify(body);
  await owner.finished();
  await sleep(50);
  const pausedAt = Date.now();
  await owner.pause();
  await owner.post("waits");
  expect(await owner.page()).toMatchObject({
    waiting: 1,
    stuck: 1,
    last24Hours: { arrived: 6, delivered: 4, hasFailedTry: true },
    routes: [
      { stuck: 1, last24Hours: { arrived: 3, delivered: 1 } },
      { stuck: 0, last24Hours: { arrived: 3, delivered: 3 } },
    ],
  });
  expect(await whenItIs(othersFrom + DAY_MS, last24Hours)).toEqual({
    arrived: 5,
    delivered: 3,
    hasFailedTry: true,
  });
  expect(await whenItIs(pausedAt + DAY_MS, owner.page)).toMatchObject({
    stuck: 1,
    last24Hours: { arrived: 1, delivered: 0, hasFailedTry: false },
  });

  // The one that waits becomes Not sent, and it came in all the same.
  await owner.untick();
  expect(await last24Hours()).toMatchObject({ arrived: 6, delivered: 4 });
});

test("an address with the ID of the app in capitals tells of its failed try too", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAppPage(app.url);
  await runWorker({
    secondsBetweenTries: [0, 0, 0, 0],
    failuresInARowBeforePause: 10,
  });
  await owner.post();
  await owner.finished();
  for (const id of [owner.appId, owner.appId.toUpperCase()])
    expect(await findApp(prisma, owner.accountId, id)).toMatchObject({
      id: owner.appId,
      last24Hours: { hasFailedTry: true },
    });
});

test("the page counts every event that came in at the same moment, also when the first one is saved last", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAppPage(app.url);
  await runWorker({ secondsBetweenChecks: 600 });
  let sendRest: () => void = () => undefined;
  const first = owner.post(
    new ReadableStream({
      start(stream) {
        const write = (text: string) => {
          stream.enqueue(new TextEncoder().encode(text));
        };
        write("fir");
        sendRest = () => {
          write("st");
          stream.close();
        };
      },
    }),
  );
  await sleep(500);
  await Promise.all(["2", "3", "4", "5", "6"].map((body) => owner.post(body)));
  sendRest();
  await first;
  expect(await owner.page()).toMatchObject({
    waiting: 6,
    last24Hours: { arrived: 6, delivered: 0 },
  });
  await owner.failing();
  app.switch = "working";
  await owner.resume();
  await owner.finished();
  expect(bodies(app.requests)).toContain("first");
  expect((await owner.page()).last24Hours).toMatchObject({
    arrived: 6,
    delivered: 6,
  });
});

test.each(["resume", "tryNow"] as const)(
  "a route whose checking had stopped starts again with %s",
  async (button) => {
    const app = apps.add();
    app.switch = "failing";
    const owner = await openAppPage(app.url);
    await runWorker({
      secondsBetweenTries: [1, 1, 1, 1],
      secondsBetweenChecks: 1,
      checkingStopsAfterSeconds: 3,
    });
    await owner.post();
    await owner.failing();
    const { since } = await owner.page();
    const stopped = async () =>
      (await owner.page()).routes[0]?.checkingStoppedAt !== null;
    await until(stopped);
    expect((await owner.page()).routes[0]?.secondsBetweenChecks).toBeNull();
    const before = app.requests.length;
    // The app is working again from its second check on, and not when this test says so: the checking may have stopped by then.
    app.answer = () =>
      button === "tryNow" && app.requests.length === before + 1
        ? { status: 500 }
        : { status: 200, afterMs: 3_000 };

    await owner[button]();
    if (button === "tryNow") {
      // It is checked again and again, and has been failing since the beginning.
      await until(() => app.requests.length === before + 2);
      expect(await owner.page()).toMatchObject({ state: "failing", since });
    }
    await owner.finished();
    expect((await owner.page()).state).toBe("working");
  },
  30_000,
);

test("Try now sends a check long before the next one is due, and no second one while it is out", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAppPage(app.url);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 600,
  });
  await owner.post();
  await owner.failing();
  app.answer = () => ({ status: 500, afterMs: 2_000 });
  const pressedAt = Date.now();
  await Promise.all([owner.tryNow(), owner.tryNow()]);
  await until(() => app.requests.length === 4);
  expect(Date.now() - pressedAt).toBeLessThan(2_000);
  expect((await owner.page()).routes[0]?.isBeingChecked).toBe(true);
  await owner.tryNow();
  await until(async () => !(await owner.page()).routes[0]?.isBeingChecked);
  await sleep(1_000);
  expect(app.requests).toHaveLength(4);

  await owner.pause();
  await owner.tryNow();
  await sleep(1_000);
  expect(app.requests).toHaveLength(4);
});

test("Try now sends a check also when the checking was about to stop", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAppPage(app.url);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 600,
    checkingStopsAfterSeconds: 3,
  });
  await owner.post();
  await owner.failing();
  await until(() => app.open === 0);
  app.switch = "working";
  await sleep(3_000);
  const { checkingStopsAfterSeconds } = rules;
  rules.checkingStopsAfterSeconds = 3;
  try {
    await owner.tryNow();
  } finally {
    rules.checkingStopsAfterSeconds = checkingStopsAfterSeconds;
  }
  await owner.finished();
  expect(app.requests).toHaveLength(4);
});

test("Try now checks each of the routes that we paused", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAppPage(app.url);
  const postFromShopify = await owner.addPoster("shopify");
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 600,
  });
  await owner.post("from Stripe");
  await postFromShopify("from Shopify");
  await until(async () =>
    (await owner.page()).routes.every(({ state }) => state === "paused"),
  );
  await owner.tryNow();
  await until(() => app.requests.length === 8);
  expect(bodies(app.requests.slice(6)).toSorted()).toEqual([
    "from Shopify",
    "from Stripe",
  ]);
});

test("a check that fails after the owner resumed leaves no check behind, and its event is sent again", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAppPage(app.url);
  await runWorker({
    secondsBetweenTries: [600, 600, 600, 600],
    secondsBetweenChecks: 600,
    openTriesPerApp: 5,
  });
  for (const body of ["1", "2", "3"]) await owner.post(body);
  await owner.failing();
  app.answer = () => ({ status: 500, afterMs: 2_000 });
  await owner.tryNow();
  await until(() => app.open === 1);
  app.answer = undefined;
  app.switch = "working";

  await owner.resume();
  await until(async () => (await owner.page()).waiting === 1);
  expect(app.open).toBe(1);
  await owner.finished();
  expect((await owner.page()).routes[0]).toMatchObject({
    state: "sending",
    failuresInARow: 0,
    jobId: null,
  });
  const [{ deliveries } = { deliveries: [] }] = await owner.events();
  expect(deliveries[0]).toMatchObject({
    triesLeft: 4,
    tries: [
      { kind: "normal", outcome: "failure" },
      { kind: "check", outcome: "failure" },
      { kind: "normal", outcome: "success" },
    ],
  });
});

test.each([200, 500])(
  "a check answered with %i after the owner paused the app changes nothing about the pause",
  async (status) => {
    const app = apps.add();
    app.switch = "failing";
    const owner = await openAppPage(app.url);
    await runWorker({
      secondsBetweenTries: [600, 600, 600, 600],
      secondsBetweenChecks: 1,
    });
    for (const body of ["1", "2", "3"]) await owner.post(body);
    await owner.failing();
    app.answer = () => ({ status, afterMs: 1_500 });
    await until(() => app.open === 1);
    await owner.pause();
    await until(() => app.open === 0);
    await sleep(2_000);

    expect(app.requests).toHaveLength(4);
    expect(await owner.page()).toMatchObject({
      state: "paused_by_owner",
      waiting: status === 200 ? 2 : 3,
      routes: [{ state: "paused", jobId: null }],
    });
    app.answer = () => ({ status: 200 });
    await owner.resume();
    await owner.finished();
  },
);

test("the event of a check that was lost with its worker is sent again after a Resume", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAppPage(app.url);
  const changedRules = {
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
  };
  const first = await runWorker(changedRules);
  await owner.post();
  await owner.failing();
  app.answer = () => ({ status: 200, afterMs: 60_000 });
  await until(() => app.open === 1);
  await first.kill();
  app.answer = () => ({ status: 200 });
  await owner.resume();
  await runWorker(changedRules);
  await owner.finished(30_000);
  expect((await owner.onlyDelivery()).delivery).toMatchObject({
    triesLeft: 4,
    tries: [{}, {}, {}, { outcome: "no_reply_recorded" }, { kind: "normal" }],
  });
}, 60_000);

test("unticking a sender turns its waiting events into Not sent, and ticking it again brings only later ones", async () => {
  const [app, other] = [apps.add(), apps.add()];
  app.answer = ({ body }) => ({
    status: body.toString() === "from Shopify" ? 200 : 500,
  });
  const owner = await openAppPage(app.url, other.url);
  const postFromShopify = await owner.addPoster("shopify");
  await runWorker({
    secondsBetweenTries: [600, 600, 600, 600],
    secondsBetweenChecks: 1,
  });
  for (const body of ["1", "2", "3", "4"]) await owner.post(body);
  await owner.failing();
  await until(() => app.open === 0);

  await owner.untick();
  const after = Date.now();
  await until(async () => (await owner.page()).waiting === 0);
  const sent = app.requests.length;
  await owner.post("while off");
  await postFromShopify("from Shopify");
  await until(() => app.requests.length > sent);
  await sleep(1_500);
  expect(bodies(app.requests.slice(sent))).toEqual(["from Shopify"]);
  const { state, routes } = await owner.page();
  expect(state).toBe("working");
  expect(routes[0]).toMatchObject({ isOn: false, state: "sending" });
  const turnedOffAt = routes[0]?.turnedOffAt;
  expect(Math.abs((turnedOffAt?.getTime() ?? 0) - after)).toBeLessThan(1_000);

  app.answer = undefined;
  await owner.tick();
  await owner.post("later");
  await owner.finished();
  expect(bodies(app.requests).at(-1)).toBe("later");
  const deliveriesTo = (await owner.events()).map(({ deliveries }) =>
    deliveries.filter(({ appId }) => appId === owner.appId),
  );
  for (const [delivery] of deliveriesTo.slice(0, 4))
    expect(delivery).toMatchObject({
      state: "not_sent",
      finishedAt: turnedOffAt,
    });
  expect(deliveriesTo[4]).toEqual([]);
  expect(deliveriesTo[6]).toMatchObject([{ state: "delivered" }]);
  expect(other.requests).toHaveLength(7);
}, 20_000);

test("an event that was on its way when its sender was unticked is Delivered or Not sent, and is not sent again", async () => {
  const app = apps.add();
  app.answer = ({ body }) => ({
    status: Number(body.toString()),
    afterMs: 1_500,
  });
  const owner = await openAppPage(app.url);
  await runWorker({ secondsBetweenTries: [0, 0, 0, 0] });
  for (const status of ["200", "500"]) await owner.post(status);
  await until(() => app.open === 2);
  await owner.untick();
  await owner.finished();
  await sleep(1_000);

  expect(app.requests).toHaveLength(2);
  const { turnedOffAt } = (await owner.page()).routes[0] ?? {};
  expect(
    (await owner.events()).map(({ deliveries: [one] }) => one),
  ).toMatchObject([
    { state: "delivered" },
    {
      state: "not_sent",
      finishedAt: turnedOffAt,
      tries: [{ outcome: "failure" }],
    },
  ]);
});

test.each(["normal try", "check"])(
  "an event whose %s is on its way while its sender is unticked and ticked again is not sent again when it fails",
  async (kind) => {
    const app = apps.add();
    app.switch = "failing";
    const owner = await openAppPage(app.url);
    await runWorker({
      secondsBetweenTries: [0, 0, 0, 0],
      secondsBetweenChecks: 1,
    });
    const sendsBefore = kind === "check" ? 3 : 0;
    app.answer = () =>
      app.requests.length > sendsBefore
        ? { status: 500, afterMs: 1_500 }
        : undefined;
    await owner.post("before");
    await until(() => app.requests.length === sendsBefore + 1);
    await owner.untick();
    const { turnedOffAt } = (await owner.page()).routes[0] ?? {};
    await owner.tick();
    await owner.finished();
    app.answer = () => ({ status: 200 });
    await owner.post("later");
    await owner.finished();
    await sleep(1_000);

    expect(bodies(app.requests.slice(sendsBefore))).toEqual([
      "before",
      "later",
    ]);
    expect(
      (await owner.events()).map(({ deliveries: [one] }) => one),
    ).toMatchObject([
      { state: "not_sent", finishedAt: turnedOffAt },
      { state: "delivered" },
    ]);
  },
);

test("three events on their way while their sender is unticked, the app paused and the sender ticked again bring no check to the app", async () => {
  const app = apps.add();
  app.answer = () => ({ status: 500, afterMs: 2_000 });
  const owner = await openAppPage(app.url);
  await runWorker({ secondsBetweenChecks: 1 });
  for (const body of ["1", "2", "3"]) await owner.post(body);
  await until(() => app.open === 3);
  await owner.untick();
  await owner.pause();
  await owner.tick();
  await owner.post("held");
  await until(() => app.open === 0);
  await sleep(2_000);
  expect(app.requests).toHaveLength(3);
  expect(await owner.page()).toMatchObject({
    state: "paused_by_owner",
    waiting: 1,
    routes: [{ isOn: true, state: "sending", jobId: null }],
  });
});

test.each([
  ["unticked", "normal try"],
  ["unticked", "check"],
  ["unticked and ticked again", "normal try"],
  ["unticked and ticked again", "check"],
])(
  "when its sender was %s, an event whose %s was lost with its worker is Not sent",
  async (change, kind) => {
    const app = apps.add();
    app.switch = "failing";
    const owner = await openAppPage(app.url);
    const changedRules = {
      secondsBetweenTries: [1, 1, 1, 1],
      secondsBetweenChecks: 1,
    };
    const first = await runWorker(changedRules);
    const sendsBefore = kind === "check" ? 3 : 0;
    app.answer = () =>
      app.requests.length > sendsBefore
        ? { status: 200, afterMs: 60_000 }
        : undefined;
    await owner.post();
    await until(() => app.requests.length === sendsBefore + 1);
    await first.kill();
    await owner.untick();
    if (change === "unticked and ticked again") await owner.tick();
    await runWorker(changedRules);
    await owner.finished(30_000);

    const { delivery } = await owner.onlyDelivery();
    expect(delivery.state).toBe("not_sent");
    expect(delivery.tries.at(-1)?.outcome).toBe("no_reply_recorded");
    expect(app.requests).toHaveLength(sendsBefore + 1);
  },
  60_000,
);

test("an event on its way while its sender is unticked and ticked again does not make the route say Sending again", async () => {
  const app = apps.add();
  app.answer = () => ({ status: 200, afterMs: 2_000 });
  const owner = await openAppPage(app.url);
  await runWorker();
  await owner.post();
  await until(() => app.open === 1);
  await owner.untick();
  await owner.tick();
  expect((await owner.page()).routes).toMatchObject([
    { isOn: true, waiting: 1, isSendingAgain: false },
  ]);
  expect(app.open).toBe(1);
  await owner.finished();
});

test("more waiting events than fit in one step are all Not sent, and events are saved meanwhile", async () => {
  const owner = await openAppPage(apps.add().url);
  for (let sent = 0; sent < 25; sent += 1) await owner.post();
  rules.deliveriesPerCatchUpStep = 1;
  const savedAt: number[] = [];
  try {
    const unticked = owner.untick().then(() => Date.now());
    for (let sent = 0; sent < 10; sent += 1) {
      await owner.post("meanwhile");
      savedAt.push(Date.now());
    }
    const untickedAt = await unticked;
    expect(savedAt.filter((at) => at < untickedAt).length).toBeGreaterThan(1);
  } finally {
    rules.deliveriesPerCatchUpStep = 1_000;
  }
  expect(await owner.page()).toMatchObject({
    waiting: 0,
    routes: [{ isOn: false }],
  });
  const events = await owner.events();
  expect(events).toHaveLength(35);
  // One that came after the last step went to nobody.
  for (const { deliveries } of events)
    expect(["not_sent", undefined]).toContain(deliveries[0]?.state);
  expect(events[24]?.deliveries[0]?.state).toBe("not_sent");
});

test.each([
  "nothing more",
  "Save again",
  "tick it again",
  "each event comes up by itself",
])(
  "a sender whose unticking breaks off half way is off at once, and none of its old events goes out (then: %s)",
  async (next) => {
    const { app, owner, worker, outages, outage } = await openFailingApp(1);
    await worker.stop();
    for (let sent = 2; sent <= 7; sent += 1) await owner.post(String(sent));
    const sends = app.requests.length;
    rules.deliveriesPerCatchUpStep = 2;
    if (next !== "each event comes up by itself")
      rules.secondsBeforeWorkerClears = 0;
    try {
      await pool.query(`
        create function break_off() returns trigger language plpgsql as $$ begin
          if (select count(*) from "Delivery" where state = 'not_sent') >= 2 then raise 'broken off'; end if;
          return new;
        end $$;
        create trigger break_off before update on "Delivery" for each row
          when (new.state = 'not_sent') execute function break_off()`);
      try {
        // Off is what she asked for, and that is saved.
        await owner.untick();
      } finally {
        await pool.query("drop function break_off cascade");
      }
      expect(await owner.page()).toMatchObject({
        state: "working",
        waiting: 5,
        routes: [{ isOn: false, isSendingAgain: false }],
      });
      expect((await outages()).open).toMatchObject({ id: outage.id });
      const { turnedOffAt } = (await owner.page()).routes[0] ?? {};

      app.answer = () => ({ status: 200 });
      if (next === "Save again") await owner.untick();
      if (next === "tick it again") await owner.tick();
      if (next === "Save again" || next === "tick it again")
        expect((await owner.page()).waiting).toBe(0);
      await runWorker();
      await owner.finished();
      if (next === "each event comes up by itself") {
        // The clearing is not over, so more could still come.
        expect((await outages()).open).toMatchObject({ waited: 7 });
        await owner.untick();
      }
      for (const { deliveries } of await owner.events())
        expect(deliveries).toMatchObject([
          { state: "not_sent", finishedAt: turnedOffAt, outageId: outage.id },
        ]);
      expect(await outages()).toMatchObject({
        open: null,
        last24Hours: [{ id: outage.id, waited: 7, waiting: 0 }],
      });
      await sleep(1_000);
      expect(app.requests).toHaveLength(sends);
    } finally {
      rules.deliveriesPerCatchUpStep = 1_000;
      rules.secondsBeforeWorkerClears = 30;
    }
  },
);

test("the receiver still saves an event when the dashboard goes silent while it unticks the sender", async () => {
  const owner = await openAppPage(apps.add().url);
  await owner.post("1");
  // The route is locked by then, and nothing more is heard until the event is saved.
  let endSilence: (error: Error) => void = () => undefined;
  const silence = new Promise<never>((_, reject) => {
    endSilence = reject;
  });
  const silent = vi.spyOn(queue, "deleteJob").mockReturnValue(silence);
  try {
    const unticking = expect(owner.untick()).rejects.toThrow();
    await until(() => silent.mock.calls.length === 1);
    await owner.post("2");
    endSilence(new Error("The dashboard is gone"));
    await unticking;
  } finally {
    silent.mockRestore();
  }
  // Nothing of the change was saved.
  expect(await owner.page()).toMatchObject({
    waiting: 2,
    routes: [{ isOn: true, turnedOffAt: null }],
  });
}, 20_000);

test("unticking is one save: it changes everything or nothing", async () => {
  const { owner, worker, outages, outage } = await openFailingApp(3);
  await worker.stop();
  await pool.query(`
    create function break_off() returns trigger language plpgsql as $$ begin raise 'broken off'; end $$;
    create trigger break_off before update on "Delivery" for each row
      when (new.state = 'not_sent') execute function break_off()`);
  try {
    await expect(owner.untick()).rejects.toThrow("broken off");
  } finally {
    await pool.query("drop function break_off cascade");
  }
  expect(await owner.page()).toMatchObject({
    state: "failing",
    waiting: 3,
    routes: [{ isOn: true, turnedOffAt: null }],
  });
  expect((await outages()).open).toMatchObject({ id: outage.id, waiting: 3 });

  await owner.untick();
  expect(await owner.page()).toMatchObject({
    state: "working",
    waiting: 0,
    routes: [{ isOn: false }],
  });
  expect(await outages()).toMatchObject({
    open: null,
    last24Hours: [{ id: outage.id, waited: 3, waiting: 0 }],
  });
  const { rows: saves } = await pool.query(`
    select xmin::text from "Route" union select xmin::text from "Delivery" union select xmin::text from "Outage"`);
  expect(saves).toHaveLength(1);
});

test.each([
  "all in one save",
  "an event is being saved at that moment",
  "more wait than fit in one save",
  "the worker does the rest",
])(
  "after unticking, everything reads the same, whichever way it went (%s)",
  async (way) => {
    const { app, owner, worker, outages, outage } = await openFailingApp(3);
    await worker.stop();
    if (way === "more wait than fit in one save")
      rules.deliveriesPerCatchUpStep = 1;
    if (way === "the worker does the rest") rules.secondsBeforeWorkerClears = 0;
    // As the receiver holds it while it saves an event.
    const saving = await pool.connect();
    try {
      if (
        way === "an event is being saved at that moment" ||
        way === "the worker does the rest"
      )
        await saving.query('begin; select from "Route" for key share');
      const unticked = owner.untick();
      if (way === "an event is being saved at that moment") {
        await until(async () => !(await owner.page()).routes[0]?.isOn);
        // Off already, and what is still to be cleared is not told as saved for a Resume.
        const page = await owner.page();
        expect(page).toMatchObject({
          waiting: 3,
          held: 0,
          since: null,
          workingSince: page.routes[0]?.turnedOffAt,
        });
        expect(isSendingAgain(page)).toBe(false);
        expect((await outages()).open).toMatchObject({ waited: 3, waiting: 3 });
        await saving.query("rollback");
      }
      await unticked;
    } finally {
      await saving.query("rollback");
      saving.release();
      rules.deliveriesPerCatchUpStep = 1_000;
      rules.secondsBeforeWorkerClears = 30;
    }
    const sends = app.requests.length;
    if (way === "the worker does the rest") {
      expect((await owner.page()).waiting).toBe(3);
      expect((await outages()).open).toMatchObject({ waited: 3, waiting: 3 });
      await runWorker();
    }
    await until(async () => (await outages()).open === null);
    const page = await owner.page();
    const turnedOffAt = page.routes[0]?.turnedOffAt;
    expect(turnedOffAt).toBeInstanceOf(Date);
    expect(page).toMatchObject({
      state: "working",
      waiting: 0,
      held: 0,
      stuck: 0,
      last24Hours: { arrived: 3, delivered: 0, hasFailedTry: true },
      routes: [
        {
          isOn: false,
          state: "sending",
          outageId: null,
          heldUpTo: null,
          jobId: null,
          isSendingAgain: false,
        },
      ],
    });
    expect((await outages()).last24Hours).toMatchObject([
      { id: outage.id, waited: 3, waiting: 0, delivered: 0, stuck: 0 },
    ]);
    for (const { deliveries } of await owner.events())
      expect(deliveries).toMatchObject([
        { state: "not_sent", finishedAt: turnedOffAt, outageId: outage.id },
      ]);
    expect(app.requests).toHaveLength(sends);
  },
);

test("a sender is off without an error when a save goes on for longer than unticking can wait, and the worker does the rest", async () => {
  const app = apps.add();
  const owner = await openAppPage(app.url);
  for (const body of ["1", "2"]) await owner.post(body);
  rules.secondsBeforeWorkerClears = 0;
  // As the receiver holds it while it saves an event.
  const saving = await pool.connect();
  try {
    await saving.query('begin; select from "Route" for key share');
    await owner.untick();
    expect(await owner.page()).toMatchObject({
      waiting: 2,
      routes: [{ isOn: false }],
    });
  } finally {
    await saving.query("rollback");
    saving.release();
    rules.secondsBeforeWorkerClears = 30;
  }
  await runWorker();
  await owner.finished();
  for (const { deliveries } of await owner.events())
    expect(deliveries).toMatchObject([{ state: "not_sent" }]);
  expect(app.requests).toEqual([]);
});

test("a sender can be unticked while its events never stop coming in", async () => {
  const owner = await openAppPage(apps.add().url);
  await pool.query(`
    create function slow() returns trigger language plpgsql as $$ begin perform pg_sleep(1); return new; end $$;
    create trigger slow after insert on "Delivery" for each row execute function slow()`);
  try {
    const unticked = new AbortController();
    const saving: Promise<void>[] = [];
    const posting = (async () => {
      while (!unticked.signal.aborted) {
        saving.push(owner.post());
        await sleep(300);
      }
    })();
    try {
      await sleep(600);
      await owner.untick();
    } finally {
      unticked.abort();
      await posting;
      await Promise.all(saving);
    }
  } finally {
    await pool.query("drop function slow cascade");
  }
  expect(await owner.page()).toMatchObject({
    waiting: 0,
    routes: [{ isOn: false }],
  });
  const events = await owner.events();
  expect(events[0]?.deliveries[0]?.state).toBe("not_sent");
});

test("a sender that is ticked again while its unticking still goes on elsewhere stays on", async () => {
  const app = apps.add();
  const owner = await openAppPage(app.url);
  for (const body of ["1", "2", "3"]) await owner.post(body);
  const goOn = await untickHalfWay(owner);
  await owner.tick();
  await goOn();
  expect(await owner.page()).toMatchObject({
    waiting: 0,
    routes: [{ isOn: true }],
  });
  await runWorker();
  await owner.post("later");
  await owner.finished();
  expect(bodies(app.requests)).toEqual(["later"]);
});

test("Resume counts only what it sends, not what is still being cleared for a sender that is off", async () => {
  const owner = await openAppPage(apps.add().url);
  const postFromShopify = await owner.addPoster("shopify");
  await owner.pause();
  for (const body of ["1", "2", "3"]) await owner.post(body);
  for (const body of ["4", "5"]) await postFromShopify(body);
  expect((await owner.page()).held).toBe(5);
  const goOn = await untickHalfWay(owner);
  const page = await owner.page();
  expect(page.waiting).toBeGreaterThan(2);
  expect(page).toMatchObject({ held: 2, routes: [{ held: 0 }, { held: 2 }] });
  expect(tellResume(page)).toBe("Resume and send 2");
  await goOn();
  expect(await owner.page()).toMatchObject({ held: 2, waiting: 2 });
});

test.each(["Event", "Delivery"])(
  "a sender unticked while an event is being saved leaves no waiting event behind (slow at %s)",
  async (table) => {
    const app = apps.add();
    const owner = await openAppPage(app.url);
    await pool.query(`
      create function slow() returns trigger language plpgsql as $$ begin perform pg_sleep(1); return new; end $$;
      create trigger slow after insert on "${table}" for each row execute function slow()`);
    try {
      const saving = owner.post();
      await sleep(500);
      await owner.untick();
      await saving;
    } finally {
      await pool.query("drop function slow cascade");
    }
    await runWorker();
    await sleep(1_000);
    expect(app.requests).toEqual([]);
    expect((await owner.page()).waiting).toBe(0);
    const [{ deliveries } = { deliveries: [] }] = await owner.events();
    // Made before she unticked it, or not at all.
    expect(deliveries.map(({ state }) => state)).toEqual(
      table === "Delivery" ? ["not_sent"] : [],
    );
  },
);

test("a new URL gets the next tries, and a new name keeps every earlier event and try", async () => {
  const [old, moved] = [apps.add(), apps.add()];
  old.switch = "failing";
  const owner = await openAppPage(old.url);
  await runWorker({ secondsBetweenTries: [2, 2, 2, 2] });
  await owner.post();
  await until(async () => (await owner.page()).lastReply !== null);
  const before = await owner.onlyDelivery();
  await owner.change({ url: moved.url, name: "Orders app" });
  await owner.finished();

  expect(old.requests).toHaveLength(1);
  expect(moved.requests).toHaveLength(1);
  expect(await owner.page()).toMatchObject({
    name: "Orders app",
    url: moved.url,
  });
  const { event, delivery } = await owner.onlyDelivery();
  expect(event.id).toBe(before.event.id);
  expect(delivery.app.name).toBe("Orders app");
  expect(delivery.tries).toMatchObject([
    before.delivery.tries[0],
    { outcome: "success" },
  ]);
  // The first request went to the old URL, and the check after each test looks at the new one.
  moved.requests.unshift(...old.requests.splice(0));
});

test("the wait before a message starts at 30 minutes and can only be 1, 5, 15, 30 or 60", async () => {
  const owner = await openAppPage(apps.add().url);
  const wait = async () => (await owner.page()).minutesBeforeFailingMessage;
  expect(await wait()).toBe(30);
  for (const minutesBeforeFailingMessage of [1, 5, 15, 30, 60]) {
    await owner.change({ minutesBeforeFailingMessage });
    expect(await wait()).toBe(minutesBeforeFailingMessage);
  }
  for (const minutesBeforeFailingMessage of [0, 2, 61, 1.5])
    await expect(owner.change({ minutesBeforeFailingMessage })).rejects.toThrow(
      "1, 5, 15, 30 or 60",
    );
  expect(await wait()).toBe(60);
});

test("a URL that nothing can be sent to and an empty name are refused, and nothing is changed", async () => {
  const owner = await openAppPage(apps.add().url);
  const before = await owner.page();
  for (const settings of [
    { name: "New", url: "http://riya:s3cret@orders.shop.in/" },
    { name: "New", url: "orders" },
    { name: "  ", url: "https://orders.shop.in/" },
  ])
    await expect(owner.change(settings)).rejects.toThrow();
  expect(await owner.page()).toEqual(before);

  // We host a test app, so its URL is ours.
  const testApp = await addTestApp(
    prisma,
    { accountId: owner.accountId, name: "Test app" },
    apps.add().url,
  );
  const changeTestApp = (settings: Parameters<typeof updateApp>[3]) =>
    updateApp(prisma, owner.accountId, testApp.id, settings);
  await expect(
    changeTestApp({ url: "https://orders.shop.in/" }),
  ).rejects.toThrow();
  await changeTestApp({ name: "Renamed" });
  expect(await findApp(prisma, owner.accountId, testApp.id)).toMatchObject({
    name: "Renamed",
    url: testApp.url,
  });
});

test("an account can neither read nor change the app of another", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAppPage(app.url);
  const stranger = await openAppPage(apps.add().url);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 600,
  });
  await owner.post();
  await owner.failing();
  await until(() => app.open === 0);
  const before = await owner.page();
  const sender = before.routes[0]?.senderId ?? "";
  const own = await stranger.page();
  const ownSender = own.routes[0]?.senderId ?? "";

  const { accountId } = stranger;
  const { appId } = owner;
  expect(await findApp(prisma, accountId, appId)).toBeNull();
  for (const attempt of [
    () => pauseApp(prisma, queue, accountId, appId),
    () => resumeApp(prisma, queue, accountId, appId),
    () => tryAppNow(prisma, queue, accountId, appId),
    () => updateApp(prisma, accountId, appId, { name: "Mine" }),
    () => turnRouteOff(prisma, queue, accountId, appId, sender),
    () => turnRouteOn(prisma, queue, accountId, appId, sender),
    () => turnRouteOn(prisma, queue, accountId, appId, ownSender),
    () => turnRouteOn(prisma, queue, accountId, own.id, sender),
  ])
    await expect(attempt()).rejects.toThrow("The account has no such");
  expect(await owner.page()).toEqual(before);
  expect(await stranger.page()).toEqual(own);
  expect(app.requests).toHaveLength(3);
});

test.each(["orders", "", "00000000-0000-0000-0000-00000000000g"])(
  "there is no app with the ID %j",
  async (id) => {
    const { accountId } = await sendTo([]);
    expect(await findApp(prisma, accountId, id)).toBeNull();
  },
);

test("ticking a sender that was left unticked when the app was added brings its later events", async () => {
  const { accountId, addPoster } = await sendTo([]);
  const post = await addPoster("shopify");
  const [stripe, shopify] = await prisma.sender.findMany({
    where: { accountId },
    orderBy: { id: "asc" },
  });
  if (!stripe || !shopify) throw new Error("A sender is missing");
  const app = apps.add();
  const { id } = await addApp(
    prisma,
    { accountId, name: "Orders app", url: app.url },
    [shopify.id],
  );
  await runWorker();
  await post("before");
  await Promise.all([
    turnRouteOn(prisma, queue, accountId, id, shopify.id),
    turnRouteOn(prisma, queue, accountId, id, shopify.id),
  ]);
  await post("after");
  await until(() => app.requests.length > 0);
  await until(
    async () => (await findApp(prisma, accountId, id))?.waiting === 0,
  );
  expect(bodies(app.requests)).toEqual(["after"]);
  expect((await findApp(prisma, accountId, id))?.routes).toMatchObject([
    { senderId: stripe.id, isOn: true },
    { senderId: shopify.id, isOn: true },
  ]);
});

test("the page says how often we check at that moment, and since when the app fails", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAppPage(app.url);
  const postFromShopify = await owner.addPoster("shopify");
  await runWorker({ secondsBetweenTries: [1, 1, 1, 1] });
  await owner.post();
  await owner.failing();
  app.switch = "working";
  await postFromShopify();
  await until(async () => (await owner.page()).waiting === 1);
  const [firstTry] = (await owner.events())[0]?.deliveries[0]?.tries ?? [];
  // Shopify gets through, and does not hide what Stripe's events get back.
  expect(await owner.page()).toMatchObject({
    state: "failing",
    since: firstTry?.startedAt,
    lastReply: { replyCode: 500 },
    routes: [
      { state: "paused", secondsBetweenChecks: 60 },
      { state: "sending", secondsBetweenChecks: null },
    ],
  });

  const checkedEvery = async (minutesLater: number) => {
    const { routes } = await whenItIs(
      Date.now() + minutesLater * 60_000,
      owner.page,
    );
    return routes[0]?.secondsBetweenChecks;
  };
  expect(await checkedEvery(29)).toBe(60);
  expect(await checkedEvery(31)).toBe(300);
});

test.each(["an accepted check", "Resume"])(
  "a route is Sending again until what was held is out, after %s",
  async (end) => {
    const app = apps.add();
    app.switch = "failing";
    const owner = await openAppPage(app.url);
    const isSendingAgain = async () =>
      (await owner.page()).routes[0]?.isSendingAgain;
    await runWorker({
      secondsBetweenTries: [1, 1, 1, 1],
      secondsBetweenChecks: end === "Resume" ? 600 : 1,
      openTriesPerApp: 1,
    });
    for (const body of ["1", "2", "3", "4", "5"]) await owner.post(body);
    await owner.failing();
    expect(await isSendingAgain()).toBe(false);
    app.answer = ({ body }) => ({
      status: 200,
      afterMs: body.toString() === "5" ? 2_000 : 400,
    });
    if (end === "Resume") await owner.resume();
    await until(async () => (await owner.page()).state === "working");
    expect(await isSendingAgain()).toBe(true);
    // The last one is on its way, and is not out until its reply is here.
    await until(() => app.open === 1 && bodies(app.requests).at(-1) === "5");
    expect(await isSendingAgain()).toBe(true);
    // A new event is not one of them.
    await until(async () => !(await isSendingAgain()));
    await owner.post("new");
    expect(await isSendingAgain()).toBe(false);
    await owner.finished();
  },
);

test("events are accepted without a wait and counted while the database update runs over 4,000 deliveries, also after it was stopped", async () => {
  const owner = await openAppPage(apps.add().url, apps.add().url);
  for (let sent = 0; sent < 2_000; sent += 25)
    await Promise.all(Array.from({ length: 25 }, () => owner.post()));
  const arrived = async () => (await owner.page()).last24Hours.arrived;

  // As it was before the update. The receiver of today needs the column itself.
  const updates = ["%_failed_tries", "%_delivery_received_at_%"];
  await pool.query(`
    alter table "Delivery" drop column "receivedAt";
    alter table "Delivery" add column "receivedAt" timestamptz(3);
    drop index "Try_failed"`);
  await pool.query(
    "delete from _prisma_migrations where migration_name like any($1)",
    [updates],
  );
  expect(await arrived()).toBe(2_000);

  // What index builds leave behind when they are stopped.
  const indexes = ["Try_failed", "Delivery_routeId_receivedAt_state_idx"];
  const areUsed = async () => {
    const { rows } = await pool.query<{ indisvalid: boolean }>(
      `select indisvalid from pg_index join pg_class on oid = indexrelid where relname = any($1)`,
      [indexes],
    );
    return rows.map(({ indisvalid }) => indisvalid);
  };
  const other = await pool.connect();
  const builder = new pg.Client(databaseUrl);
  await builder.connect();
  await builder.query("set statement_timeout = '500ms'");
  await other.query(
    'begin; lock table "Try", "Delivery" in row exclusive mode',
  );
  await expect(
    builder.query(
      `create index concurrently "Try_failed" on "Try"("routeId", "finishedAt") where "outcome" = 'failure'`,
    ),
  ).rejects.toThrow("statement timeout");
  await expect(
    builder.query(
      `create index concurrently "Delivery_routeId_receivedAt_state_idx" on "Delivery"("routeId", "receivedAt", "state")`,
    ),
  ).rejects.toThrow("statement timeout");
  await builder.end();
  await other.query("rollback");
  expect(await areUsed()).toEqual([false, false]);

  // A slow database that stops long statements, as Supabase does.
  const { pathname } = new URL(databaseUrl);
  await pool.query(`
    alter database "${pathname.slice(1)}" set statement_timeout = '2s';
    create function slow() returns trigger language plpgsql as $$ begin perform pg_sleep(0.001); return new; end $$;
    create trigger slow before update on "Delivery" for each row execute function slow()`);
  // A save that goes on when the first step wants the table.
  await other.query('begin; lock table "Delivery" in row exclusive mode');
  const ending = (async () => {
    await until(async () => {
      const { rowCount } = await pool.query(
        `select from pg_locks where relation = '"Delivery"'::regclass and mode = 'AccessExclusiveLock' and not granted`,
      );
      return rowCount !== 0;
    }, 60_000);
    await sleep(2_500);
  })().finally(async () => {
    await other.query("rollback");
    other.release();
  });

  let accepted = 2_000;
  let longest = 0;
  const updated = new AbortController();
  const posting = (async () => {
    while (!updated.signal.aborted) {
      const postedAt = performance.now();
      await owner.post();
      longest = Math.max(longest, performance.now() - postedAt);
      accepted += 1;
    }
  })();
  const reading = (async () => {
    while (!updated.signal.aborted) {
      const atLeast = accepted;
      const counted = await arrived();
      expect(counted).toBeGreaterThanOrEqual(atLeast);
      // One more can be saved whose answer is still on its way.
      expect(counted).toBeLessThanOrEqual(accepted + 1);
    }
  })();
  const updating = (async () => {
    try {
      await promisify(exec)("pnpm --filter database run migrate", {
        env: { ...process.env, DIRECT_URL: databaseUrl, DO_NOT_TRACK: "1" },
      });
    } finally {
      updated.abort();
      await Promise.allSettled([ending]);
      await pool.query("drop function slow cascade");
    }
  })();
  const results = await Promise.allSettled([
    updating,
    ending,
    posting,
    reading,
  ]);
  for (const result of results)
    if (result.status === "rejected") throw result.reason;
  expect(accepted).toBeGreaterThan(2_010);
  expect(longest).toBeLessThan(1_000);
  expect(await arrived()).toBe(accepted);
  expect(await areUsed()).toEqual([true, true]);
  const { rowCount: wrong } = await pool.query(`
    select from "Delivery" delivery join "Event" event on event.id = "eventId"
    where delivery."receivedAt" is distinct from event."receivedAt"`);
  expect(wrong).toBe(0);
}, 180_000);

test("the database update gets through while Postgres cleans the tables up, and holds a save up for 1.5 seconds at most", async () => {
  const owner = await openAppPage(apps.add().url);
  await owner.post();
  // As it was before the update. The receiver of today needs the column itself.
  await pool.query(`
    alter table "Delivery" drop column "receivedAt";
    alter table "Delivery" add column "receivedAt" timestamptz(3)`);
  await pool.query(
    "delete from _prisma_migrations where migration_name like any($1)",
    [["%_failed_tries", "%_delivery_received_at_%"]],
  );
  // The lock of the clean-up. It goes when somebody has waited for it for 1 second, as Postgres sees to by itself.
  const cleanUp = async (table: string) => {
    const cleaner = await pool.connect();
    await cleaner.query(
      `begin; lock table "${table}" in share update exclusive mode`,
    );
    return async () => {
      try {
        await until(async () => {
          const { rowCount } = await pool.query(
            `select from pg_locks where relation = $1::regclass and mode = 'AccessExclusiveLock'
              and waitstart < clock_timestamp() - interval '1 second'`,
            [`"${table}"`],
          );
          return rowCount !== 0;
        }, 90_000);
      } finally {
        await cleaner.query("rollback");
        cleaner.release();
      }
    };
  };
  const ends = [await cleanUp("Try"), await cleanUp("Delivery")];
  const updated = new AbortController();
  let accepted = 1;
  let longest = 0;
  const posting = (async () => {
    while (!updated.signal.aborted) {
      const postedAt = performance.now();
      await owner.post();
      longest = Math.max(longest, performance.now() - postedAt);
      accepted += 1;
    }
  })();
  const updating = promisify(exec)("pnpm --filter database run migrate", {
    env: { ...process.env, DIRECT_URL: databaseUrl, DO_NOT_TRACK: "1" },
  }).finally(() => {
    updated.abort();
  });
  const results = await Promise.allSettled([
    updating,
    posting,
    ...ends.map((end) => end()),
  ]);
  for (const result of results)
    if (result.status === "rejected") throw result.reason;
  expect(longest).toBeGreaterThan(900);
  expect(longest).toBeLessThan(2_000);
  expect((await owner.page()).last24Hours.arrived).toBe(accepted);
}, 180_000);

test("the page counts only what came in for its own app", async () => {
  const [app, other] = [apps.add(), apps.add()];
  const owner = await openAppPage(app.url, other.url);
  await runWorker();
  await owner.untick();
  for (const body of ["1", "2", "3"]) await owner.post(body);
  await owner.finished();
  expect((await owner.page()).last24Hours).toMatchObject({
    arrived: 0,
    delivered: 0,
  });
  await owner.tick();
  await owner.post("4");
  await owner.finished();
  expect((await owner.page()).last24Hours).toMatchObject({
    arrived: 1,
    delivered: 1,
  });
  expect((await owner.routeTo(other.url)).last24Hours).toMatchObject({
    arrived: 4,
    delivered: 4,
  });
});

test("the page counts 1,000 events that waited in an outage and are then delivered, and is there within 2 seconds", async () => {
  const { app, owner, outages, outage } = await openFailingApp(1, {
    openTriesPerApp: 10,
  });
  for (let sent = 1; sent < 1_000; sent += 37)
    await Promise.all(
      Array.from({ length: Math.min(37, 1_000 - sent) }, () => owner.post()),
    );
  const openPage = async () => {
    const askedAt = performance.now();
    const page = await owner.page();
    const listed = await findOutages(prisma, owner.accountId, owner.appId);
    expect(performance.now() - askedAt).toBeLessThan(2_000);
    return { page, listed };
  };
  await until(async () => (await outages()).open?.waited === 1_000);
  expect(await openPage()).toMatchObject({
    page: {
      waiting: 1_000,
      last24Hours: { arrived: 1_000, delivered: 0 },
    },
    listed: [{ id: outage.id, endedAt: null, waited: 1_000, waiting: 1_000 }],
  });

  app.switch = "working";
  await owner.resume();
  await owner.finished(90_000);
  await until(async () => (await outages()).open === null);
  expect(await openPage()).toMatchObject({
    page: {
      state: "working",
      waiting: 0,
      last24Hours: { arrived: 1_000, delivered: 1_000 },
      lastReply: { outcome: "success" },
    },
    listed: [{ id: outage.id, waited: 1_000, waiting: 0, delivered: 1_000 }],
  });
  expect(await findOutages(prisma, randomUUID(), owner.appId)).toEqual([]);
}, 120_000);

test("the page always says since when the app works: since its last outage or pause by hand, or since it was added", async () => {
  const before = Date.now();
  const { app, owner, outages } = await openFailingApp(1);
  expect((await owner.page()).workingSince).toBeNull();
  app.switch = "working";
  await owner.resume();
  await owner.finished();
  await until(async () => (await outages()).open === null);
  const [{ recoveredAt } = { recoveredAt: null }] = (await outages())
    .last24Hours;
  expect(recoveredAt).toBeInstanceOf(Date);
  expect((await owner.page()).workingSince).toEqual(recoveredAt);

  const threeDaysLater = Date.now() + 3 * DAY_MS;
  expect(await whenItIs(threeDaysLater, owner.page)).toMatchObject({
    workingSince: recoveredAt,
    last24Hours: { hasFailedTry: false },
  });

  await owner.pause();
  expect((await owner.page()).workingSince).toBeNull();
  const resumedFrom = Date.now();
  await owner.resume();
  const resumedAt = (await owner.page()).workingSince;
  expect(resumedAt?.getTime()).toBeGreaterThanOrEqual(resumedFrom);
  expect(resumedAt?.getTime()).toBeLessThanOrEqual(Date.now());
  await owner.untick();
  expect((await owner.page()).workingSince).toEqual(resumedAt);

  const { workingSince } = await (await openAppPage(apps.add().url)).page();
  expect(workingSince?.getTime()).toBeGreaterThanOrEqual(before);
  expect(workingSince?.getTime()).toBeLessThanOrEqual(Date.now());
});

test("an app whose only failing sender is unticked works since then, and the page does not say that no delivery failed", async () => {
  const { owner, outages } = await openFailingApp(1);
  // Its last try is from long before.
  const untickedAt = Date.now() + 25 * 60 * 60_000;
  await whenItIs(untickedAt, owner.untick);
  const [outage] = (await outages()).last24Hours;
  expect(outage?.endedAt?.getTime()).toBeGreaterThanOrEqual(untickedAt);
  expect(await whenItIs(untickedAt + 60_000, owner.page)).toMatchObject({
    state: "working",
    workingSince: outage?.endedAt,
    last24Hours: { hasFailedTry: true },
  });
});

test("the page tells since when an app fails until it answers, and since when it works from then on, not from the end of the outage", async () => {
  const { app, owner, outages, outage } = await openFailingApp(3, {
    secondsBetweenTries: [600, 600, 600, 600],
  });
  const zone = "Asia/Kolkata";
  const { startedAt } = outage;
  const failingSince = `Failing since ${when(startedAt, zone)}.`;
  const failing = await owner.page();
  expect(tellState(failing, zone)).toBe(
    `${failingSince} We try again every minute.`,
  );
  expect(isSendingAgain(failing)).toBe(false);

  app.answer = ({ body }) => ({
    status: body.toString() === "1" ? 500 : 200,
    afterMs: 3_000,
  });
  await owner.resume();
  const resumed = await owner.page();
  expect(resumed).toMatchObject({
    state: "working",
    since: startedAt,
    workingSince: null,
  });
  expect(isSendingAgain(resumed)).toBe(true);
  expect(tellState(resumed, zone)).toBe(failingSince);

  // One of the three has to wait 10 minutes for its next try, so the outage goes on.
  await until(async () => {
    const page = await owner.page();
    return page.waiting === 1 && !isSendingAgain(page);
  });
  const { open } = await outages();
  expect(open).toMatchObject({ waiting: 1, endedAt: null });
  expect(open?.overAt).toBeInstanceOf(Date);
  const answered = await owner.page();
  expect(answered).toMatchObject({
    state: "working",
    since: null,
    workingSince: open?.overAt,
  });
  expect(isSendingAgain(answered)).toBe(false);
  expect(tellState(answered, zone)).toBe(
    `Working since ${when(open?.overAt ?? new Date(0), zone)}.`,
  );

  // The outage ends when that one is dealt with, and the app has worked since long before.
  await sleep(1_100);
  await owner.untick();
  const [ended] = (await outages()).last24Hours;
  expect(Number(ended?.endedAt)).toBeGreaterThan(Number(open?.overAt) + 1_000);
  expect((await owner.page()).workingSince).toEqual(open?.overAt);
});

test("the page tells how many events are saved for an app that we stopped trying, without those of a sender that is off", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAppPage(app.url);
  const postFromShopify = await owner.addPoster("shopify");
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
    checkingStopsAfterSeconds: 3,
  });
  for (const body of ["1", "2", "3"]) await owner.post(body);
  for (const body of ["4", "5"]) await postFromShopify(body);
  await until(
    async () =>
      (await owner.page()).routes.every(
        ({ checkingStoppedAt }) => checkingStoppedAt,
      ),
    20_000,
  );
  expect(tellStoppedTrying(await owner.page())).toBe(
    "Orders app has failed for 0 minutes and we have stopped trying. 5 events are saved. Press Send all when the app is fixed.",
  );
  expect(tellResume(await owner.page())).toBe("Send all");
  expect(tellButtons(await owner.page())).toBe(
    "Try now sends one waiting event from each failing sender to see if the app works again. Send all sends every waiting event now. Pause stops everything we send to this app until you resume.",
  );
  const goOn = await untickHalfWay(owner);
  const page = await owner.page();
  expect(page.waiting).toBeGreaterThan(2);
  expect(tellStoppedTrying(page)).toContain(" 2 events are saved.");
  await goOn();
}, 40_000);

test("the page offers to re-send exactly the stuck events of the senders that are on", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAppPage(app.url);
  const postFromShopify = await owner.addPoster("shopify");
  await runWorker({
    secondsBetweenTries: [0, 0, 0, 0],
    failuresInARowBeforePause: 100,
  });
  for (const body of ["1", "2"]) await owner.post(body);
  for (const body of ["3", "4", "5"]) await postFromShopify(body);
  await owner.finished();
  expect(countStuckToResend(await owner.page())).toBe(5);
  await owner.untick();
  const page = await owner.page();
  expect(page.stuck).toBe(5);
  expect(countStuckToResend(page)).toBe(3);

  app.switch = "working";
  const question = await countResendable(prisma, owner.accountId, {
    filters: { state: "stuck", appId: owner.appId },
  });
  expect(question.apps).toMatchObject([{ count: 3 }]);
  await resendCounted(prisma, queue, owner.accountId, question.id);
  await owner.finished();
  expect(await owner.page()).toMatchObject({
    stuck: 2,
    last24Hours: { arrived: 5, delivered: 3 },
  });
  expect(countStuckToResend(await owner.page())).toBe(0);
});

test("the page reads a handful of tries, however many its app has had", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAppPage(app.url);
  const worker = await runWorker({
    openTriesPerApp: 10,
    secondsBetweenTries: [0, 0, 0, 0],
    failuresInARowBeforePause: 1_000_000,
  });
  for (let sent = 0; sent < 400; sent += 50)
    await Promise.all(Array.from({ length: 50 }, () => owner.post()));
  await owner.finished(120_000);
  app.switch = "working";
  await owner.post("last");
  await owner.finished();
  await worker.stop();
  await pool.query("analyze");
  // One connection, because Postgres counts what each one reads and adds it up later.
  const onePool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  const onePrisma = createPrisma(onePool);
  onTestFinished(async () => {
    await onePrisma.$disconnect();
    await onePool.end();
  });
  expect(await onePrisma.try.count()).toBe(2_001);
  const triesRead = async () => {
    await onePool.query("select pg_stat_force_next_flush()");
    const { rows } = await onePool.query<{ read: number }>(
      `select (seq_tup_read + idx_tup_fetch)::int as read from pg_stat_user_tables where relname = 'Try'`,
    );
    return rows[0]?.read ?? NaN;
  };
  const before = await triesRead();
  const page = await findApp(onePrisma, owner.accountId, owner.appId);
  expect(page).toMatchObject({
    stuck: 400,
    last24Hours: { arrived: 401, delivered: 1, hasFailedTry: true },
    lastReply: { outcome: "success" },
  });
  expect((await triesRead()) - before).toBeLessThan(10);
}, 180_000);

/** Starts to untick the first sender and holds it up between two of its saves, the first of which turned the sender off. */
async function untickHalfWay({
  accountId,
  appId,
  page,
}: Awaited<ReturnType<typeof openAppPage>>) {
  const onePool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  const onePrisma = createPrisma(onePool);
  rules.deliveriesPerCatchUpStep = 1;
  const senderId = (await page()).routes[0]?.senderId ?? "";
  const unticking = turnRouteOff(onePrisma, queue, accountId, appId, senderId);
  // Whoever has the only connection holds up the next save.
  let connection = await onePool.connect();
  while ((await page()).routes[0]?.isOn) {
    connection.release();
    connection = await onePool.connect();
  }
  let isHeldUp = true;
  const goOn = async () => {
    if (isHeldUp) connection.release();
    isHeldUp = false;
    await unticking;
  };
  onTestFinished(async () => {
    await goOn();
    rules.deliveriesPerCatchUpStep = 1_000;
    await onePrisma.$disconnect();
    await onePool.end();
  });
  return goOn;
}

/** The page of an app that has failed `failed` events and has one open outage. */
async function openFailingApp(
  failed: number,
  changedRules: Parameters<typeof runWorker>[0] = {},
) {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAppPage(app.url);
  const rulesHere = {
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 600,
    ...changedRules,
  };
  const worker = await runWorker(rulesHere);
  for (let number = 1; number <= failed; number += 1)
    await owner.post(String(number));
  await owner.failing();
  await until(() => app.open === 0);
  const outages = () => owner.outagesOf(app.url);
  const { open } = await outages();
  if (!open) throw new Error("There is no outage");
  return { app, owner, worker, rules: rulesHere, outages, outage: open };
}

test("a pause by hand opens no outage, also when replies that were on their way fail", async () => {
  const app = apps.add();
  app.answer = () => ({ status: 500, afterMs: 700 });
  const owner = await openAppPage(app.url);
  await runWorker({ secondsBetweenTries: [1, 1, 1, 1] });
  for (const body of ["1", "2", "3"]) await owner.post(body);
  await until(() => app.open === 3);
  await owner.pause();
  await owner.post("4");
  await until(() => app.open === 0);
  await sleep(1_500);
  expect(app.requests).toHaveLength(3);
  expect(await owner.page()).toMatchObject({
    state: "paused_by_owner",
    waiting: 4,
  });
  expect((await owner.outagesOf(app.url)).last24Hours).toEqual([]);

  app.answer = undefined;
  await owner.resume();
  await owner.finished();
  // Up to 3 go out at the same time, so they can arrive in another order.
  expect(bodies(app.requests.slice(3)).toSorted()).toEqual([
    "1",
    "2",
    "3",
    "4",
  ]);
  expect((await owner.outagesOf(app.url)).last24Hours).toEqual([]);
});

test("a pause by hand while the events of an outage go out keeps them in it, and it ends after Resume", async () => {
  const { app, owner, outages, outage } = await openFailingApp(5, {
    openTriesPerApp: 1,
  });
  expect(await owner.page()).toMatchObject({ since: outage.startedAt });
  app.answer = () => ({ status: 200, afterMs: 400 });
  const before = app.requests.length;
  await owner.resume();
  await until(() => app.requests.length === before + 2);
  await owner.pause();
  await until(() => app.open === 0);
  await sleep(1_000);
  const { waiting } = await owner.page();
  expect(waiting).toBeGreaterThan(0);
  expect((await outages()).open).toMatchObject({
    id: outage.id,
    waited: 5,
    waiting,
  });

  await owner.resume();
  await owner.finished();
  await until(async () => (await outages()).open === null);
  expect((await outages()).last24Hours).toMatchObject([
    { id: outage.id, waited: 5, delivered: 5 },
  ]);
});

test("a pause by hand before the held events have their turn again loses none of them, and the outage ends", async () => {
  const { app, owner, worker, rules, outages, outage } =
    await openFailingApp(5);
  await worker.stop();
  app.switch = "working";
  const before = app.requests.length;
  await owner.resume();
  await owner.pause();
  expect((await outages()).open).toMatchObject({ id: outage.id });
  await owner.resume();
  await runWorker(rules);
  await owner.finished();
  await until(async () => (await outages()).open === null);
  expect(bodies(app.requests.slice(before)).toSorted()).toEqual([
    "1",
    "2",
    "3",
    "4",
    "5",
  ]);
  expect((await outages()).last24Hours).toMatchObject([
    { id: outage.id, waited: 5, delivered: 5 },
  ]);
});

test("Resume of an app that is still broken stays in the same outage, and the next one starts at its own first failure", async () => {
  const { app, owner, outages, outage } = await openFailingApp(3);
  const before = app.requests.length;
  await owner.resume();
  await until(() => app.requests.length > before);
  await owner.failing();
  await until(() => app.open === 0);
  expect(await owner.page()).toMatchObject({ since: outage.startedAt });
  expect((await outages()).last24Hours).toMatchObject([
    { id: outage.id, endedAt: null },
  ]);

  app.switch = "working";
  await owner.resume();
  await owner.finished();
  await until(async () => (await outages()).open === null);

  app.switch = "failing";
  const failsAgainAt = Date.now();
  await owner.post();
  await owner.failing();
  const { open } = await outages();
  expect(open?.id).not.toBe(outage.id);
  expect(open?.startedAt.getTime()).toBeGreaterThanOrEqual(
    failsAgainAt - CLOCK_SLACK_MS,
  );
});

test("unticking the only failing sender ends the outage, once the event that was on its way is dealt with", async () => {
  const { app, owner, outages, outage } = await openFailingApp(3, {
    secondsBetweenChecks: 1,
  });
  app.answer = () => ({ status: 500, afterMs: 1_500 });
  await until(() => app.open === 1);
  await owner.untick();
  expect(await owner.page()).toMatchObject({ state: "working", waiting: 1 });
  expect((await outages()).open).toMatchObject({ id: outage.id, waiting: 1 });
  await owner.finished();
  await until(async () => (await outages()).open === null);
  expect((await outages()).last24Hours).toMatchObject([
    { id: outage.id, waited: 3, waiting: 0, delivered: 0, stuck: 0 },
  ]);
});

test("an event that is being saved while its failing sender is unticked is counted in the outage", async () => {
  const { owner, outages } = await openFailingApp(1);
  await pool.query(`
    create function slow() returns trigger language plpgsql as $$ begin perform pg_sleep(1); return new; end $$;
    create trigger slow after insert on "Delivery" for each row execute function slow()`);
  try {
    const saving = owner.post("2");
    await sleep(500);
    await owner.untick();
    await saving;
  } finally {
    await pool.query("drop function slow cascade");
  }
  await until(async () => (await outages()).open === null);
  expect(await outages()).toMatchObject({
    last24Hours: [{ waited: 2, waiting: 0, delivered: 0, stuck: 0 }],
  });
});

test.each(["the only one", "one of two", "after a Resume"])(
  "the page says Working as soon as the failing sender is unticked, also while an event of it is on its way (%s)",
  async (which) => {
    const { app, owner, outages, outage } = await openFailingApp(3, {
      secondsBetweenChecks: 1,
    });
    if (which === "one of two") await owner.addPoster("shopify");
    app.answer = () => ({ status: 500, afterMs: 3_000 });
    if (which === "after a Resume") await owner.resume();
    const onTheirWay = which === "after a Resume" ? 3 : 1;
    await until(() => app.open === onTheirWay);
    await owner.untick();
    const page = await owner.page();
    expect((await outages()).open).toMatchObject({ id: outage.id });
    const turnedOffAt = page.routes[0]?.turnedOffAt ?? new Date(0);
    expect(page).toMatchObject({
      state: "working",
      since: null,
      workingSince: turnedOffAt,
      waiting: onTheirWay,
    });
    expect(isSendingAgain(page)).toBe(false);
    expect(tellState(page, "Asia/Kolkata")).toBe(
      `Working since ${when(turnedOffAt, "Asia/Kolkata")}.`,
    );
    await until(async () => (await outages()).open === null);
  },
);

test("Failing since stays the first failed try when the app is paused by hand, resumed and fails again in the same outage", async () => {
  const { app, owner, outages, outage } = await openFailingApp(1);
  const zone = "Asia/Kolkata";
  await owner.pause();
  await sleep(1_100);
  const before = app.requests.length;
  await owner.resume();
  expect((await owner.page()).since).toEqual(outage.startedAt);
  await until(() => app.requests.length > before);
  await owner.failing();
  const page = await owner.page();
  expect((await outages()).open).toMatchObject({ id: outage.id });
  expect(page.since).toEqual(outage.startedAt);
  expect(tellState(page, zone)).toBe(
    `Failing since ${when(outage.startedAt, zone)}. We try again every minute.`,
  );
});

test("unticking a sender whose events are going out again ends the outage", async () => {
  const { app, owner, worker, outages, outage } = await openFailingApp(3);
  await worker.stop();
  await owner.resume();
  await owner.untick();
  expect(await owner.page()).toMatchObject({ state: "working", waiting: 0 });
  expect(await outages()).toMatchObject({
    open: null,
    last24Hours: [{ id: outage.id, waited: 3 }],
  });
  expect(app.requests.length).toBeGreaterThan(0);
});

test("unticking a sender while held events go out leaves a new event, which was never held, out of the outage", async () => {
  const { app, owner, worker, outages, outage } = await openFailingApp(3, {
    secondsBetweenChecks: 1,
    deliveriesPerCatchUpStep: 2,
  });
  // The next step would come an hour later, so the catch-up is still under way when the sender is unticked.
  await pool.query(`
    create function come_later() returns trigger language plpgsql as $$ begin new.start_after = now() + interval '1 hour'; return new; end $$;
    create trigger come_later before insert on pgboss.job for each row
      when (new.data ? 'catchUpAfter') execute function come_later()`);
  try {
    app.switch = "working";
    await until(async () => (await owner.page()).waiting === 0);
    await worker.stop();
    await owner.post("new");
    expect((await outages()).open).toMatchObject({ waited: 3, waiting: 0 });
    await owner.untick();
  } finally {
    await pool.query("drop function come_later cascade");
  }
  expect(await outages()).toMatchObject({
    open: null,
    last24Hours: [{ id: outage.id, waited: 3, delivered: 3 }],
  });
  expect((await owner.events()).at(-1)?.deliveries).toMatchObject([
    { state: "not_sent" },
  ]);
});

test("a sender that is unticked and ticked again is out of the outage of the other one, and fails later in a new one", async () => {
  const app = apps.add();
  const failing = new Set(["Stripe", "Shopify"]);
  app.answer = ({ body }) => ({
    status: failing.has(body.toString()) ? 500 : 200,
  });
  const owner = await openAppPage(app.url);
  const postFromShopify = await owner.addPoster("shopify");
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
  });
  await owner.post("Stripe");
  await postFromShopify("Shopify");
  await until(async () =>
    (await owner.page()).routes.every(({ state }) => state === "paused"),
  );
  await until(() => app.open === 0);
  const outages = () => owner.outagesOf(app.url);
  const { open: first } = await outages();
  await owner.untick();
  await owner.tick();
  expect((await outages()).open?.id).toBe(first?.id);
  failing.delete("Shopify");
  await until(async () => (await outages()).open === null);

  const failsAgainAt = Date.now();
  await owner.post("Stripe");
  await owner.failing();
  const { open: second, last24Hours } = await outages();
  expect(last24Hours).toHaveLength(2);
  expect(second?.id).not.toBe(first?.id);
  expect(second?.startedAt.getTime()).toBeGreaterThanOrEqual(
    failsAgainAt - CLOCK_SLACK_MS,
  );
}, 20_000);
