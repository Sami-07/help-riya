import { setTimeout as sleep } from "node:timers/promises";
import { addApp } from "database/account";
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
import { rules } from "database/rules";
import pg from "pg";
import { afterAll, expect, test, vi } from "vitest";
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
  await owner.pause();
  for (const body of ["2", "3", "4"]) await owner.post(body);
  await sleep(3_000);
  expect(app.requests).toHaveLength(3);
  expect((await owner.page()).state).toBe("paused_by_owner");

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

  await owner.post("a day ago");
  await owner.post("refused");
  for (const body of ["1", "2", "3"]) await postFromShopify(body);
  await owner.finished();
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

  const [dayOld] = await owner.events();
  await prisma.event.update({
    where: { id: dayOld?.id ?? "" },
    data: { receivedAt: new Date(Date.now() - 24 * 60 * 60_000 - 1_000) },
  });
  expect(await last24Hours()).toMatchObject({ arrived: 5, delivered: 3 });

  const moveFailures = (by: string) =>
    pool.query(
      `update "Try" set "finishedAt" = "finishedAt" + $1::interval where outcome = 'failure'`,
      [by],
    );
  await moveFailures("-24 hours -1 second");
  expect(await owner.page()).toMatchObject({
    stuck: 1,
    last24Hours: { arrived: 5, hasFailedTry: false },
  });
  // Back again, for the check after each test.
  await moveFailures("24 hours 1 second");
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
  await prisma.route.updateMany({
    where: { appId: owner.appId },
    data: {
      pausedAt: new Date(Date.now() - rules.checkingStopsAfterSeconds * 1000),
    },
  });
  app.switch = "working";
  await owner.tryNow();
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

test.each(["nothing more", "Save again", "tick it again"])(
  "a sender whose unticking breaks off half way is off at once, and none of its old events goes out (then: %s)",
  async (next) => {
    const { app, owner, worker, outages, outage } = await openFailingApp(1);
    await worker.stop();
    for (let sent = 2; sent <= 7; sent += 1) await owner.post(String(sent));
    const sends = app.requests.length;
    rules.deliveriesPerCatchUpStep = 2;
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
        await expect(owner.untick()).rejects.toThrow("broken off");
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
      if (next !== "nothing more") expect((await owner.page()).waiting).toBe(0);
      await runWorker();
      await owner.finished();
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
  await prisma.app.update({
    where: { id: owner.appId },
    data: { kind: "test_app" },
  });
  await expect(
    owner.change({ url: "https://orders.shop.in/" }),
  ).rejects.toThrow();
  await owner.change({ name: "Renamed" });
  expect(await owner.page()).toMatchObject({
    name: "Renamed",
    url: before.url,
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

  const pausedMinutesAgo = (minutes: number) =>
    prisma.route.updateMany({
      where: { appId: owner.appId, state: "paused" },
      data: { pausedAt: new Date(Date.now() - minutes * 60_000) },
    });
  const checkedEvery = async () =>
    (await owner.page()).routes[0]?.secondsBetweenChecks;
  await pausedMinutesAgo(29);
  expect(await checkedEvery()).toBe(60);
  await pausedMinutesAgo(31);
  expect(await checkedEvery()).toBe(300);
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

test("the page reads a handful of tries, however many its app has had", async () => {
  const app = apps.add();
  const owner = await openAppPage(app.url);
  await runWorker();
  await owner.post();
  await owner.finished();
  await pool.query(`
    insert into "Try" (id, "deliveryId", "routeId", kind, resend, "startedAt", "finishedAt", outcome, reason)
    select gen_random_uuid(), "deliveryId", "routeId", kind, resend, "startedAt" - n * interval '1 minute', "finishedAt" - n * interval '1 minute', 'failure', 'the connection was refused'
    from "Try", generate_series(1, 5000) n`);
  await pool.query('analyze "Try"');
  // One connection, because Postgres counts what each one reads and adds it up later.
  const onePool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  const onePrisma = createPrisma(onePool);
  const triesRead = async () => {
    await onePool.query("select pg_stat_force_next_flush()");
    const { rows } = await onePool.query<{ read: number }>(
      `select (seq_tup_read + idx_tup_fetch)::int as read from pg_stat_user_tables where relname = 'Try'`,
    );
    return rows[0]?.read ?? NaN;
  };
  const before = await triesRead();
  const page = await findApp(onePrisma, owner.accountId, owner.appId);
  expect(page?.lastReply?.outcome).toBe("success");
  expect((await triesRead()) - before).toBeLessThan(10);
  await onePrisma.$disconnect();
  await onePool.end();
});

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
