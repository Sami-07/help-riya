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
import { afterAll, expect, test } from "vitest";
import {
  apps,
  CLOCK_SLACK_MS,
  databaseUrl,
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
      turnRouteOn(prisma, accountId, appId, await firstSender()),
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

  app.switch = "working";
  await owner.resume();
  await owner.finished();
  expect((await owner.page()).state).toBe("working");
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
  "an event whose %s was lost with its worker is Not sent when its sender was unticked",
  async (kind) => {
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
    await runWorker(changedRules);
    await owner.finished(30_000);

    const { delivery } = await owner.onlyDelivery();
    expect(delivery.state).toBe("not_sent");
    expect(delivery.tries.at(-1)?.outcome).toBe("no_reply_recorded");
    expect(app.requests).toHaveLength(sendsBefore + 1);
  },
  60_000,
);

test("more waiting events than fit in one step are all Not sent, and events are saved meanwhile", async () => {
  const owner = await openAppPage(apps.add().url);
  for (let sent = 0; sent < 25; sent += 1) await owner.post();
  rules.deliveriesPerCatchUpStep = 10;
  try {
    await owner.untick();
  } finally {
    rules.deliveriesPerCatchUpStep = 1_000;
  }
  expect(await owner.page()).toMatchObject({
    waiting: 0,
    routes: [{ isOn: false }],
  });
  for (const { deliveries } of await owner.events())
    expect(deliveries[0]?.state).toBe("not_sent");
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
    () => turnRouteOn(prisma, accountId, appId, sender),
    () => turnRouteOn(prisma, accountId, appId, ownSender),
    () => turnRouteOn(prisma, accountId, own.id, sender),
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
    turnRouteOn(prisma, accountId, id, shopify.id),
    turnRouteOn(prisma, accountId, id, shopify.id),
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
