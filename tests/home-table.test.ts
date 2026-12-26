import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { addApp, addSender } from "database/account";
import { findApp } from "database/app";
import {
  pauseApp,
  resumeApp,
  turnRouteOff,
  turnRouteOn,
} from "database/controls";
import { findHome } from "database/home";
import { findHomeTable } from "database/home-table";
import { openQueue } from "database/open-queue";
import { countResendable, resendCounted } from "database/resend";
import { afterAll, expect, test, vi } from "vitest";
import {
  apps,
  nameOfApp,
  pool,
  prisma,
  runWorker,
  sendTo,
  until,
} from "./event-path.ts";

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

/** Does something in this process, such as a press or a look at Home, while the clock stands at this time. */
async function at<T>(time: number, act: () => Promise<T>) {
  vi.useFakeTimers({ now: time, toFake: ["Date"] });
  try {
    return await act();
  } finally {
    vi.useRealTimers();
  }
}

/** The part of a migration that fills in what was saved before it. */
function fillOf(name: string) {
  const file = `../database/prisma/migrations/${name}/migration.sql`;
  const sql = readFileSync(new URL(file, import.meta.url), "utf8");
  return sql.slice(sql.indexOf("-- Written by hand"));
}

/** An account with one app at each URL, all set up long ago, and the table that its owner sees on Home. */
async function openHome(...urls: string[]) {
  let longAgo = Date.now() - 7 * DAY;
  // The table is in the order in which its apps and senders were added, so no two are added at the same moment.
  const setUp = <T>(act: () => Promise<T>) => at((longAgo += 1), act);
  const account = await setUp(() => sendTo([]));
  const { accountId } = account;
  for (const [index, url] of urls.entries())
    await setUp(() =>
      addApp(prisma, { accountId, name: nameOfApp(index), url }),
    );
  const { id: appId } = await prisma.app.findFirstOrThrow({
    where: { accountId },
    orderBy: { id: "asc" },
  });
  const press = [prisma, queue, accountId, appId] as const;
  return {
    ...account,
    addPoster: (kind: Parameters<typeof account.addPoster>[0]) =>
      setUp(() => account.addPoster(kind)),
    appId,
    table: () => findHomeTable(prisma, accountId),
    /** The owner's buttons on the first app. */
    pause: () => pauseApp(...press),
    resume: () => resumeApp(...press),
    untick: (senderId: string) => turnRouteOff(...press, senderId),
    tick: (senderId: string) => turnRouteOn(...press, senderId),
    resendAll: async () => {
      const { id } = await countResendable(prisma, accountId, {
        filters: { state: "stuck", appId },
      });
      await resendCounted(prisma, queue, accountId, id);
    },
  };
}

/** What Home's table says of each app that works, up to its address. */
async function tellWorking(accountId: string) {
  const table = await findHomeTable(prisma, accountId);
  const home = await findHome(prisma, accountId, "UTC");
  return renderToStaticMarkup(HomeTable({ table, home, timeZone: "UTC" }))
    .replace(/<[^>]+>/g, "")
    .match(/Working.*?(?=http)/g);
}
const HAD_NONE = "Working. No failed delivery in the last 24 hours";

const WORKING = { state: "working", since: null };
const POLL = { timeout: 12_000, interval: 50 };
const QUICK = { secondsBetweenTries: [0, 0, 0, 0], secondsBetweenChecks: 0.5 };

test("on a normal day each app is a group with its address and one row per sender, all delivered and with no mark", async () => {
  const [orders, analytics] = [apps.add(), apps.add()];
  const owner = await openHome(orders.url, analytics.url);
  const postFromOther = await owner.addPoster("other");
  const stranger = await openHome(orders.url);
  await runWorker();
  await owner.post("1");
  await owner.post("2");
  await postFromOther("3");
  await stranger.post("4");
  await owner.finished();
  await stranger.finished();

  const row = (name: string, arrived: number) => ({
    sender: { name },
    parts: [],
    arrived,
    delivered: arrived,
    waiting: 0,
    stuck: 0,
    lastReply: { outcome: "success", replyCode: 200, reason: null },
  });
  const rows = [row("Stripe", 2), row("Loyalty points", 1)];
  expect((await owner.table()).apps).toMatchObject([
    { ...WORKING, name: "Orders app", url: orders.url, rows },
    { ...WORKING, name: "Orders app 2", url: analytics.url, rows },
  ]);
  const atAnalytics = (await owner.table()).apps[1];
  const delivery = (await owner.events())
    .at(-1)
    ?.deliveries.find(({ appId }) => appId === atAnalytics?.id);
  expect(atAnalytics?.rows[1]?.lastReply?.finishedAt).toEqual(
    delivery?.finishedAt,
  );
});

test("only an app without a failed try in the last 24 hours is said to have had none, as on its own page", async () => {
  const [flaky, healthy] = [apps.add(), apps.add()];
  flaky.answer = () => ({ status: flaky.requests.length < 3 ? 500 : 200 });
  const owner = await openHome(flaky.url, healthy.url);
  await runWorker(QUICK);
  await owner.post();
  await owner.finished();
  expect(await owner.outagesOf(flaky.url)).toMatchObject({ last24Hours: [] });
  const { deliveries = [] } = (await owner.events())[0] ?? {};
  expect(deliveries.map(({ state }) => state)).toEqual([
    "delivered",
    "delivered",
  ]);

  const told = async () => {
    const { apps } = await owner.table();
    const pages = await Promise.all(
      apps.map(({ id }) => findApp(prisma, owner.accountId, id)),
    );
    return {
      onHome: await tellWorking(owner.accountId),
      onPages: pages.map((page) => page?.last24Hours.hasFailedTry),
    };
  };
  expect(await told()).toEqual({
    onHome: ["Working", HAD_NONE],
    onPages: [true, false],
  });
  expect(await at(Date.now() + DAY + MINUTE, told)).toEqual({
    onHome: [HAD_NONE, HAD_NONE],
    onPages: [false, false],
  });
});

test("an app whose only stuck event is older than 24 hours is not said to have had no failed delivery", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openHome(app.url);
  await runWorker({ ...QUICK, failuresInARowBeforePause: 100 });
  await owner.post();
  await owner.finished();
  const aDayLater = <T>(look: () => Promise<T>) =>
    at(Date.now() + DAY + MINUTE, look);
  expect((await aDayLater(owner.table)).apps).toMatchObject([
    { ...WORKING, hasFailedTry: false, rows: [{ stuck: 0 }] },
  ]);
  const told = () => tellWorking(owner.accountId);
  expect(await aDayLater(told)).toEqual(["Working"]);

  app.switch = "working";
  await owner.resendAll();
  await owner.finished();
  expect(await aDayLater(told)).toEqual([HAD_NONE]);
});

test("an amber mark begins when the app's failure did, and a sender that failed later has a mark of its own", async () => {
  const [orders, analytics] = [apps.add(), apps.add()];
  const broken = new Set(["from Stripe", "from Shopify"]);
  orders.answer = ({ body }) => ({
    status: broken.has(body.toString()) ? 500 : 200,
  });
  const owner = await openHome(orders.url, analytics.url);
  const postFromShopify = await owner.addPoster("shopify");
  // Three tries take 2 seconds, so the failure begins well before the pause.
  await runWorker({ ...QUICK, secondsBetweenTries: [1, 1, 1, 1] });
  const routes = () => owner.routesTo(orders.url);
  const states = async () => (await routes()).map(({ state }) => state);
  await owner.post("from Stripe");
  await expect.poll(states, POLL).toEqual(["paused", "sending"]);
  await postFromShopify("from Shopify");
  await expect.poll(states, POLL).toEqual(["paused", "paused"]);

  const { open } = await owner.outagesOf(orders.url);
  const page = await findApp(prisma, owner.accountId, owner.appId);
  expect(page?.since).toEqual(open?.startedAt);
  const [stripeRoute, shopifyRoute] = await routes();
  const failing = { kind: "failing", outageId: open?.id, endedAt: null };
  const stripe = { ...failing, startedAt: page?.since };
  const firstOfShopify = await prisma.try.findFirst({
    where: { routeId: shopifyRoute?.id ?? "" },
    orderBy: { startedAt: "asc" },
  });
  const shopify = { ...failing, startedAt: firstOfShopify?.startedAt };
  expect(Number(stripeRoute?.pausedAt) - Number(page?.since)).toBeGreaterThan(
    1_000,
  );
  expect((await owner.table()).apps).toMatchObject([
    {
      state: "failing",
      since: open?.startedAt,
      failures: [{ outageId: open?.id, endedAt: null, waited: 2, waiting: 2 }],
      rows: [
        { parts: [stripe], arrived: 1, waiting: 1, delivered: 0 },
        { parts: [shopify], arrived: 1, waiting: 1, delivered: 0 },
      ],
    },
    {
      ...WORKING,
      failures: [],
      rows: [
        { parts: [], arrived: 1, delivered: 1, waiting: 0 },
        { parts: [], arrived: 1, delivered: 1, waiting: 0 },
      ],
    },
  ]);
  expect((await owner.table()).apps[0]?.rows[0]?.lastReply).toMatchObject({
    outcome: "failure",
    replyCode: 500,
  });

  broken.delete("from Stripe");
  await expect.poll(states, POLL).toEqual(["sending", "paused"]);
  const stripeEndedAt = (await routes())[0]?.pauseEndedAt;
  const stripeOver = { parts: [{ ...stripe, endedAt: stripeEndedAt }] };
  expect((await owner.table()).apps[0]).toMatchObject({
    state: "failing",
    rows: [stripeOver, { parts: [shopify] }],
  });

  broken.clear();
  await expect.poll(states, POLL).toEqual(["sending", "sending"]);
  await owner.finished();
  const shopifyEndedAt = (await routes())[1]?.pauseEndedAt;
  expect(Number(shopifyEndedAt)).toBeGreaterThan(Number(stripeEndedAt));
  const [over] = (await owner.outagesOf(orders.url)).last24Hours;
  expect((await owner.table()).apps[0]).toMatchObject({
    state: "working",
    since: over?.overAt,
    rows: [
      stripeOver,
      { parts: [{ ...shopify, endedAt: shopifyEndedAt }], delivered: 1 },
    ],
  });
});

test("a mark begins at its sender's own first failed try, also when the outage of the app began later", async () => {
  const app = apps.add();
  app.answer = ({ body }) => ({
    status: body.toString() === "good" ? 200 : 500,
  });
  const owner = await openHome(app.url);
  const postFromShopify = await owner.addPoster("shopify");
  await runWorker({ ...QUICK, secondsBetweenTries: [4, 0, 0, 0] });
  const lastReplies = async () =>
    (await owner.table()).apps[0]?.rows.map(
      ({ lastReply }) => lastReply?.outcome,
    );
  await postFromShopify("bad");
  await expect.poll(lastReplies, POLL).toEqual([undefined, "failure"]);
  await owner.post("good");
  await expect.poll(lastReplies, POLL).toEqual(["success", "failure"]);
  await Promise.all([1, 2, 3].map(() => owner.post("bad")));
  const states = async () =>
    (await owner.routesTo(app.url)).map(({ state }) => state);
  await expect
    .poll(states, { ...POLL, timeout: 20_000 })
    .toEqual(["paused", "paused"]);

  const { open } = await owner.outagesOf(app.url);
  const firstOfShopify = await prisma.try.findFirst({
    where: { route: { sender: { kind: "shopify" } } },
    orderBy: { startedAt: "asc" },
  });
  expect(Number(firstOfShopify?.startedAt)).toBeLessThan(
    Number(open?.startedAt),
  );
  expect((await owner.table()).apps[0]?.rows).toMatchObject([
    { parts: [{ kind: "failing", startedAt: open?.startedAt }] },
    { parts: [{ kind: "failing", startedAt: firstOfShopify?.startedAt }] },
  ]);
  app.answer = () => ({ status: 200 });
  await owner.finished();
}, 30_000);

test("an app that takes an event again and then fails on has a second mark, from the first of its new failures", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openHome(app.url);
  await runWorker({ ...QUICK, secondsBetweenTries: [1, 1, 1, 1] });
  const route = () => owner.routeTo(app.url);
  await owner.post("taken");
  await owner.post("refused");
  await expect.poll(async () => (await route()).state, POLL).toBe("paused");
  app.answer = ({ body }) => ({
    status: body.toString() === "taken" ? 200 : 500,
  });
  await expect.poll(async () => (await route()).pauseNumber, POLL).toBe(2);

  const { pausedAt, pauseEndedAt } = await route();
  const { open } = await owner.outagesOf(app.url);
  const failedAgainAt = await prisma.try.findFirstOrThrow({
    where: {
      kind: "normal",
      outcome: "failure",
      startedAt: { gt: pauseEndedAt ?? undefined },
    },
    orderBy: { startedAt: "asc" },
  });
  expect(Number(pausedAt) - Number(failedAgainAt.startedAt)).toBeGreaterThan(
    1_000,
  );
  const failing = { kind: "failing", outageId: open?.id };
  const parts = [
    { ...failing, startedAt: open?.startedAt, endedAt: pauseEndedAt },
    { ...failing, startedAt: failedAgainAt.startedAt, endedAt: null },
  ];
  // It is still the same outage, so the app has been failing since its start.
  expect((await owner.table()).apps).toMatchObject([
    { state: "failing", since: open?.startedAt, rows: [{ parts }] },
  ]);

  // A third pause and a Resume change what the outage tells, not where the marks before them begin.
  const firstTwo = async () =>
    (await owner.table()).apps[0]?.rows[0]?.parts
      .filter(({ kind }) => kind === "failing")
      .slice(0, 2)
      .map(({ startedAt }) => startedAt);
  const starts = parts.map(({ startedAt }) => startedAt);
  app.answer = ({ body }) => ({
    status: body.toString() === "refused" ? 500 : 200,
  });
  await owner.post("taken as well");
  await expect.poll(async () => (await route()).pauseNumber, POLL).toBe(3);
  expect((await owner.outagesOf(app.url)).open?.id).toBe(open?.id);
  expect(await firstTwo()).toEqual(starts);
  await owner.pause();
  await owner.resume();
  expect(await firstTwo()).toEqual(starts);
}, 30_000);

test("an app that failed 6 times has 6 marks, each with the times that Home tells for it", async () => {
  const app = apps.add();
  const owner = await openHome(app.url);
  await runWorker(QUICK);
  const state = async () => (await owner.routeTo(app.url)).state;
  for (let failure = 0; failure < 6; failure += 1) {
    app.switch = "failing";
    await owner.post();
    await expect.poll(state, POLL).toBe("paused");
    app.switch = "working";
    await expect.poll(state, POLL).toBe("sending");
    await owner.finished();
  }
  const { handled } = await findHome(prisma, owner.accountId, null);
  const outages = (await owner.outagesOf(app.url)).last24Hours.toReversed();
  expect(handled[0]?.outages.map(({ id }) => id)).toEqual(
    outages.map(({ id }) => id),
  );
  const marks = outages.map(({ id, startedAt, pausesEndedAt }) => ({
    kind: "failing",
    outageId: id,
    startedAt,
    endedAt: pausesEndedAt,
  }));
  // Home tells the time of the app's answer, and the mark ends with the pause, which that answer ended.
  for (const { overAt, pausesEndedAt } of outages)
    expect(Number(pausesEndedAt) - Number(overAt)).toBeLessThan(2_000);
  expect(marks).toHaveLength(6);
  const [table] = (await owner.table()).apps;
  expect(table).toMatchObject({
    state: "working",
    since: outages.at(-1)?.overAt,
    rows: [{ parts: marks, arrived: 6, delivered: 6 }],
  });
  expect(table?.failures).toEqual(
    outages.map(({ id, startedAt, overAt }) => ({
      outageId: id,
      startedAt,
      endedAt: overAt,
      waited: 1,
      delivered: 1,
      waiting: 0,
      stuck: 0,
      stillStuck: 0,
    })),
  );
}, 30_000);

test("the label of a failure tells how many of its events are stuck, and whether they still need her", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openHome(app.url);
  await runWorker({ ...QUICK, secondsBetweenTries: [1, 1, 1, 1] });
  const state = async () => (await owner.routeTo(app.url)).state;
  await owner.post("bad");
  await expect.poll(state, POLL).toBe("paused");
  await owner.post("good");
  const failures = async () => (await owner.table()).apps[0]?.failures;
  expect(await failures()).toMatchObject([
    { endedAt: null, waited: 2, waiting: 2, delivered: 0, stuck: 0 },
  ]);

  app.answer = ({ body }) => ({
    status: body.toString() === "bad" ? 500 : 200,
  });
  const open = async () => (await owner.outagesOf(app.url)).open;
  await until(async () => (await open())?.delivered === 1);
  // A success between its failures keeps the route from being paused again.
  while (await open()) {
    await owner.post("good");
    await sleep(200);
  }
  await owner.finished();
  const over = { waited: 2, waiting: 0, delivered: 1, stuck: 1 };
  expect(await failures()).toMatchObject([{ ...over, stillStuck: 1 }]);

  app.answer = undefined;
  app.switch = "working";
  await owner.resendAll();
  await owner.finished();
  expect(await failures()).toMatchObject([{ ...over, stillStuck: 0 }]);
}, 30_000);

test("failures that were over before their pauses were kept get their marks from the tries", async () => {
  const app = apps.add();
  const owner = await openHome(app.url);
  await runWorker(QUICK);
  const route = () => owner.routeTo(app.url);
  const isPaused = async (pauseNumber: number) => {
    await expect
      .poll(route, POLL)
      .toMatchObject({ state: "paused", pauseNumber });
  };
  const recover = async () => {
    app.switch = "working";
    await owner.finished();
    await expect
      .poll(async () => (await owner.outagesOf(app.url)).open, POLL)
      .toBeNull();
  };
  app.switch = "failing";
  await owner.post();
  await isPaused(1);
  await recover();
  app.switch = "failing";
  await owner.post();
  await isPaused(2);
  await owner.resume();
  await isPaused(3);
  await recover();
  const parts = async () => (await owner.table()).apps[0]?.rows[0]?.parts ?? [];
  const kept = await parts();
  expect(kept).toHaveLength(3);

  // As it was before the table was there.
  await pool.query('truncate "RoutePause"');
  expect(await parts()).toEqual([]);
  const migration = fillOf("20261226190500_earlier_pauses");
  await pool.query(migration);
  const found = await parts();
  expect(found.map(({ kind }) => kind)).toEqual(kept.map(({ kind }) => kind));
  // The try has the time of the reply, and the pause was saved moments after it.
  for (const [index, { startedAt, endedAt }] of kept.entries()) {
    const start = Number(found[index]?.startedAt) - Number(startedAt);
    const end = Number(found[index]?.endedAt) - Number(endedAt);
    expect(Math.abs(start)).toBeLessThan(1_000);
    expect(Math.abs(end)).toBeLessThan(1_000);
  }
  // A pause that has its row does not get a second one.
  await pool.query(migration);
  expect(await parts()).toEqual(found);
}, 30_000);

test("each pause by the owner is a hatched part on every row of that app, the ones that ended and the one still on", async () => {
  const [orders, analytics] = [apps.add(), apps.add()];
  const owner = await openHome(orders.url, analytics.url);
  await owner.addPoster("shopify");
  const now = Date.now();
  const ago = (minutes: number) => now - minutes * MINUTE;
  const part = (startedAt: number, endedAt: number | null) => ({
    kind: "paused_by_owner",
    startedAt: new Date(startedAt),
    endedAt: endedAt === null ? null : new Date(endedAt),
  });
  await at(ago(300), owner.pause);
  await at(ago(270), owner.resume);
  const first = part(ago(300), ago(270));
  expect((await owner.table()).apps[0]).toMatchObject({
    state: "working",
    since: new Date(ago(270)),
    rows: [{ parts: [first] }, { parts: [first] }],
  });

  await at(ago(120), owner.pause);
  await at(ago(100), owner.resume);
  await at(ago(40), owner.pause);
  await owner.post();
  const parts = [first, part(ago(120), ago(100)), part(ago(40), null)];
  expect((await owner.table()).apps).toMatchObject([
    {
      state: "paused_by_owner",
      since: new Date(ago(40)),
      rows: [
        { parts, arrived: 1, waiting: 1 },
        { parts, arrived: 0, waiting: 0 },
      ],
    },
    { ...WORKING, rows: [{ parts: [] }, { parts: [] }] },
  ]);
  await runWorker();
  await until(() => analytics.requests.length === 1);
  await owner.resume();
  await owner.finished();
});

test("a pause by the owner in the middle of a failure ends the amber mark, as nothing is sent from then on", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openHome(app.url);
  await runWorker(QUICK);
  await owner.post();
  const state = async () => (await owner.routeTo(app.url)).state;
  await expect.poll(state, POLL).toBe("paused");
  await owner.pause();
  const { since: pausedAt } = (await owner.table()).apps[0] ?? {};
  const { open } = await owner.outagesOf(app.url);
  const failedAt = open?.startedAt;
  expect(Number(pausedAt)).toBeGreaterThan(Number(failedAt));
  const failing = { kind: "failing", startedAt: failedAt, endedAt: pausedAt };
  const byOwner = { kind: "paused_by_owner", startedAt: pausedAt };
  const failure = { startedAt: failedAt, waited: 1 };
  expect((await owner.table()).apps).toMatchObject([
    {
      state: "paused_by_owner",
      failures: [{ ...failure, endedAt: pausedAt, waiting: 1 }],
      rows: [{ parts: [failing, { ...byOwner, endedAt: null }] }],
    },
  ]);

  app.switch = "working";
  await owner.resume();
  await owner.finished();
  const [over] = (await owner.outagesOf(app.url)).last24Hours;
  expect((await owner.table()).apps).toMatchObject([
    {
      state: "working",
      since: expect.any(Date) as Date,
      failures: [{ ...failure, endedAt: over?.overAt, delivered: 1 }],
      rows: [
        { parts: [failing, { ...byOwner, endedAt: expect.any(Date) as Date }] },
      ],
    },
  ]);
});

test("the bar is grey before the app was there and while its sender was unticked, and no other part lies over that", async () => {
  const app = apps.add();
  const { accountId } = await sendTo([]);
  const now = Date.now();
  const ago = (minutes: number) => new Date(now - minutes * MINUTE);
  const on = (minutes: number, act: () => Promise<unknown>) =>
    at(ago(minutes).getTime(), act);
  const sender = await prisma.sender.findFirstOrThrow({ where: { accountId } });
  await on(600, () =>
    addApp(prisma, { accountId, name: "Orders app", url: app.url }),
  );
  const { id: appId } = await prisma.app.findFirstOrThrow({
    where: { accountId },
  });
  const press = [prisma, queue, accountId, appId] as const;
  const parts = async (time = now, name = "Stripe") => {
    const { apps } = await at(time, () => findHomeTable(prisma, accountId));
    return apps[0]?.rows.find(({ sender }) => sender.name === name)?.parts;
  };
  const notSetUp = { kind: "not_set_up", endedAt: ago(600) };
  expect(await parts()).toEqual([
    { ...notSetUp, startedAt: new Date(now - DAY) },
  ]);

  await on(500, () => turnRouteOff(...press, sender.id));
  await on(400, () => turnRouteOn(...press, sender.id));
  await on(350, () => pauseApp(...press));
  await on(300, () => turnRouteOff(...press, sender.id));
  await on(200, () => turnRouteOn(...press, sender.id));
  await on(150, () => resumeApp(...press));
  const off = { kind: "off", startedAt: ago(500), endedAt: ago(400) };
  const byOwner = { kind: "paused_by_owner" };
  expect(await parts()).toMatchObject([
    notSetUp,
    off,
    { ...byOwner, startedAt: ago(350), endedAt: ago(300) },
    { kind: "off", startedAt: ago(300), endedAt: ago(200) },
    { ...byOwner, startedAt: ago(200), endedAt: ago(150) },
  ]);

  // A sender that is added while the app is paused has no part of that pause from before it.
  await on(100, () => pauseApp(...press));
  await on(50, () =>
    addSender(prisma, { accountId, kind: "shopify", name: "Shopify" }),
  );
  await on(20, () => resumeApp(...press));
  expect(await parts(now, "Shopify")).toMatchObject([
    { kind: "not_set_up", endedAt: ago(50) },
    { ...byOwner, startedAt: ago(50), endedAt: ago(20) },
  ]);

  const aDayAfter = (minutes: number) => ago(minutes).getTime() + DAY;
  expect((await parts(aDayAfter(600) - 1))?.[0]).toMatchObject(notSetUp);
  expect((await parts(aDayAfter(600)))?.[0]).toMatchObject(off);
  expect((await parts(aDayAfter(400)))?.[0]).toMatchObject(byOwner);
});

test("a pause from before the 24 hours has no part where all of it that is left lies under the grey", async () => {
  const { accountId } = await sendTo([]);
  const now = Date.now();
  const ago = (hours: number) => new Date(now - hours * 60 * MINUTE);
  const on = <T>(hours: number, act: () => Promise<T>) =>
    at(ago(hours).getTime(), act);
  const stripe = await prisma.sender.findFirstOrThrow({ where: { accountId } });
  const { id: appId } = await on(80, () =>
    addApp(prisma, { accountId, name: "Orders app", url: apps.add().url }),
  );
  const press = [prisma, queue, accountId, appId] as const;
  await on(72, () => pauseApp(...press));
  await on(48, () => turnRouteOff(...press, stripe.id));
  await on(10, () => turnRouteOn(...press, stripe.id));
  await on(10, () =>
    addSender(prisma, { accountId, kind: "shopify", name: "Shopify" }),
  );

  const { apps: groups } = await at(now, () =>
    findHomeTable(prisma, accountId),
  );
  const parts = new Map(
    groups[0]?.rows.map((row) => [row.sender.name, row.parts]),
  );
  const byOwner = {
    kind: "paused_by_owner",
    startedAt: ago(10),
    endedAt: null,
  };
  expect(parts.get("Stripe")).toEqual([
    { kind: "off", startedAt: ago(48), endedAt: ago(10) },
    byOwner,
  ]);
  expect(parts.get("Shopify")).toEqual([
    { kind: "not_set_up", startedAt: ago(24), endedAt: ago(10) },
    byOwner,
  ]);
});

test("the grey of a sender that is unticked while it fails begins where its amber mark ends", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openHome(app.url);
  await runWorker(QUICK);
  await owner.post();
  const { senderId } = await owner.routeTo(app.url);
  await expect
    .poll(async () => (await owner.routeTo(app.url)).state, POLL)
    .toBe("paused");
  await owner.untick(senderId);
  await owner.tick(senderId);
  const parts = (await owner.table()).apps[0]?.rows[0]?.parts;
  expect(parts).toMatchObject([{ kind: "failing" }, { kind: "off" }]);
  expect(parts?.[0]?.endedAt).toEqual(parts?.[1]?.startedAt);
});

test("a sender that was unticked before this was kept is grey too, up to the first event that the app got again", async () => {
  const app = apps.add();
  const owner = await openHome(app.url);
  await runWorker();
  const { senderId, id } = await owner.routeTo(app.url);
  const parts = async () => (await owner.table()).apps[0]?.rows[0]?.parts;
  await owner.untick(senderId);
  await owner.post("not for the app");
  await owner.tick(senderId);
  await owner.post("for the app");
  await owner.finished();
  const [kept] = (await parts()) ?? [];
  const { turnedOffAt } = await prisma.route.findUniqueOrThrow({
    where: { id },
  });
  expect(kept).toMatchObject({ kind: "off", startedAt: turnedOffAt });

  // As it was before the table was there.
  await pool.query('truncate "RouteOff"');
  await pool.query(fillOf("20261226193000_route_off"));
  await pool.query(fillOf("20261226193500_earlier_offs"));
  const [, first] = await prisma.event.findMany({
    where: { accountId: owner.accountId },
    orderBy: { receivedAt: "asc" },
  });
  expect(await parts()).toEqual([
    // The time that the route was made is in its id.
    expect.objectContaining({ kind: "not_set_up" }),
    { kind: "off", startedAt: turnedOffAt, endedAt: first?.receivedAt },
  ]);
});

test("a part is shown until its end is 24 hours ago, and one that began before that keeps its own start", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openHome(app.url);
  await runWorker(QUICK);
  await owner.post();
  const state = async () => (await owner.routeTo(app.url)).state;
  await expect.poll(state, POLL).toBe("paused");
  const { open } = await owner.outagesOf(app.url);
  app.switch = "working";
  await expect.poll(state, POLL).toBe("sending");
  const { pauseEndedAt } = await owner.routeTo(app.url);
  await owner.finished();
  await owner.pause();
  const { since } = (await owner.table()).apps[0] ?? {};

  const partsAt = async (time: number) =>
    (await at(time, owner.table)).apps[0]?.rows[0]?.parts;
  const failing = {
    kind: "failing",
    outageId: open?.id,
    startedAt: open?.startedAt,
    endedAt: pauseEndedAt,
  };
  const byOwner = { kind: "paused_by_owner", startedAt: since, endedAt: null };
  const aDayAfterItsEnd = Number(pauseEndedAt) + DAY;
  expect(await partsAt(aDayAfterItsEnd - 1)).toEqual([failing, byOwner]);
  expect(await partsAt(aDayAfterItsEnd)).toEqual([byOwner]);
  expect(await partsAt(aDayAfterItsEnd + 3 * DAY)).toEqual([byOwner]);

  await owner.resume();
  const { endedAt } = (await partsAt(Date.now()))?.[1] ?? {};
  const over = { ...byOwner, endedAt };
  expect(await partsAt(Number(endedAt) + DAY - 1)).toEqual([over]);
  expect(await partsAt(Number(endedAt) + DAY)).toEqual([]);
});

test("Not sent is in no count, a sender turned off has no row, and Stuck and Waiting have their own counts", async () => {
  const app = apps.add();
  app.answer = ({ body }) => ({
    status: body.toString() === "bad" ? 500 : 200,
  });
  const owner = await openHome(app.url);
  const postFromShopify = await owner.addPoster("shopify");
  await runWorker({
    secondsBetweenTries: [0, 0, 0, 0],
    failuresInARowBeforePause: 100,
  });
  await owner.post("good");
  await owner.post("bad");
  await postFromShopify("good");
  await owner.finished();
  await owner.pause();
  await owner.post("waits");
  await postFromShopify("waits");

  const counts = async () =>
    (await owner.table()).apps[0]?.rows.map(
      ({ sender, arrived, delivered, waiting, stuck }) => [
        sender.name,
        { arrived, delivered, waiting, stuck },
      ],
    );
  const shopify = [
    "Shopify",
    { arrived: 2, delivered: 1, waiting: 1, stuck: 0 },
  ];
  expect(await counts()).toEqual([
    ["Stripe", { arrived: 3, delivered: 1, waiting: 1, stuck: 1 }],
    shopify,
  ]);

  const { senderId } = (await owner.routesTo(app.url))[0] ?? {};
  await owner.untick(senderId ?? "");
  expect(await counts()).toEqual([shopify]);
  // Its stuck event still needs her, so the app did not go without a failed delivery.
  expect((await owner.table()).apps).toMatchObject([{ hasStuck: true }]);
  expect((await owner.table()).apps).toMatchObject([{ hasFailedTry: true }]);
  await owner.tick(senderId ?? "");
  expect(await counts()).toEqual([
    ["Stripe", { arrived: 2, delivered: 1, waiting: 0, stuck: 1 }],
    shopify,
  ]);
  await owner.resume();
  await owner.finished();
});

test("the counts are of the events that arrived in exactly the last 24 hours", async () => {
  const app = apps.add();
  const owner = await openHome(app.url);
  await runWorker();
  await owner.post("1");
  await sleep(20);
  await owner.post("2");
  await owner.finished();
  const [first, second] = (await owner.events()).map(({ receivedAt }) =>
    Number(receivedAt),
  );
  if (!first || !second) throw new Error("There are no two events");

  const countsAt = async (time: number) => {
    const { from, to, apps } = await at(time, owner.table);
    expect([Number(from), Number(to)]).toEqual([time - DAY, time]);
    const { arrived, delivered } = apps[0]?.rows[0] ?? {};
    return [arrived, delivered];
  };
  expect(await countsAt(first + DAY)).toEqual([2, 2]);
  expect(await countsAt(first + DAY + 1)).toEqual([1, 1]);
  expect(await countsAt(second + DAY)).toEqual([1, 1]);
  expect(await countsAt(second + DAY + 1)).toEqual([0, 0]);
  // What the app answered last is told however long ago that was.
  expect(
    (await at(second + 2 * DAY, owner.table)).apps[0]?.rows[0]?.lastReply,
  ).toMatchObject({ replyCode: 200 });
});

test("Stuck counts the last 24 hours like the other three, also while Home still says that an older event needs her", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openHome(app.url);
  await runWorker({
    secondsBetweenTries: [0, 0, 0, 0],
    failuresInARowBeforePause: 100,
  });
  await owner.post();
  await owner.finished();
  const arrivedAt = Number((await owner.events())[0]?.receivedAt);
  const stuckAt = async (time: number) =>
    (await at(time, owner.table)).apps[0]?.rows[0]?.stuck;
  expect(await stuckAt(arrivedAt + DAY)).toBe(1);
  expect(await stuckAt(arrivedAt + DAY + 1)).toBe(0);
  const home = await at(arrivedAt + DAY + 1, () =>
    findHome(prisma, owner.accountId, null),
  );
  expect(home.needsYou).toMatchObject([{ kind: "stuck", stuck: 1 }]);
});

test("a busy day whose events came in side by side is counted exactly, without the events of the day before", async () => {
  const [orders, analytics] = [apps.add(), apps.add()];
  const owner = await openHome(orders.url, analytics.url);
  const postFromShopify = await owner.addPoster("shopify");
  const postAll = async (stripe: number, shopify: number) => {
    const posts = [
      ...Array.from({ length: stripe }, () => owner.post),
      ...Array.from({ length: shopify }, () => postFromShopify),
    ];
    while (posts.length > 0)
      await Promise.all(posts.splice(-50).map((post) => post()));
  };
  await at(Date.now() - DAY - MINUTE, () => postAll(150, 100));
  await postAll(600, 400);

  const counts = async () =>
    (await owner.table()).apps.map(({ rows }) =>
      rows.map(({ arrived, delivered, waiting, stuck }) => [
        arrived,
        delivered,
        waiting,
        stuck,
      ]),
    );
  const waiting = [
    [600, 0, 600, 0],
    [400, 0, 400, 0],
  ];
  expect(await counts()).toEqual([waiting, waiting]);

  await runWorker();
  await owner.finished(120_000);
  const delivered = [
    [600, 600, 0, 0],
    [400, 400, 0, 0],
  ];
  expect(await counts()).toEqual([delivered, delivered]);
}, 180_000);
