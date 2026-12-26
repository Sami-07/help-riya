import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  pauseApp,
  resumeApp,
  turnRouteOff,
  turnRouteOn,
  updateApp,
} from "database/controls";
import { findEvents, type EventFilters } from "database/events";
import { openQueue } from "database/open-queue";
import { findOutage } from "database/outage";
import {
  cancelResend,
  countResendable,
  countTicked,
  resendCounted,
  resendDeliveries,
} from "database/resend";
import { rules } from "database/rules";
import { afterAll, expect, test, vi } from "vitest";
import {
  apps,
  nameOfApp,
  openJobs,
  pool,
  prisma,
  runWorker,
  sendTo,
  until,
  worker,
} from "./event-path.ts";

const boss = openQueue(pool, "pgboss");
afterAll(() => boss.stop());

const resend = (accountId: string, deliveryIds: string[]) =>
  resendDeliveries(prisma, boss, accountId, deliveryIds);

/** What the question before a re-send of these events states: each app with its count. */
const counts = async (
  accountId: string,
  filters: EventFilters = {},
  eventIds?: string[],
) => {
  const { apps } = await countResendable(prisma, accountId, {
    filters,
    eventIds,
  });
  return apps.map(({ app, count }) => [app.name, count]);
};

/** Asks and then presses "Re-send", for the ticked events or for every one that matches. */
const askAndResend = async (
  accountId: string,
  filters: EventFilters = {},
  eventIds?: string[],
  beforeThePress?: () => Promise<unknown>,
) => {
  const { id } = await countResendable(prisma, accountId, {
    filters,
    eventIds,
  });
  await beforeThePress?.();
  return resendCounted(prisma, boss, accountId, id);
};

// Fails one event alone without pausing its route, and quickly.
const QUICK_STUCK = {
  secondsBetweenTries: [0, 0, 0, 0],
  failuresInARowBeforePause: 100,
};

test("a Delivered event that is re-sent reaches the app again with the same ID", async () => {
  const app = apps.add();
  const { accountId, post, onlyDelivery, finished } = await sendTo([app.url]);
  await runWorker();
  await post("the same body");
  await finished();
  const before = (await onlyDelivery()).delivery;
  app.answer = () => ({ status: 201, body: "Again" });
  expect(await resend(accountId, [before.id])).toBe(1);
  await until(() => app.requests.length === 2);
  await finished();

  const [first, second] = app.requests;
  expect(second?.eventId).toBe(first?.eventId);
  expect(second?.body.toString()).toBe("the same body");
  const { delivery } = await onlyDelivery();
  expect(delivery).toMatchObject({
    id: before.id,
    state: "delivered",
    triesLeft: 4,
    resentAt: [expect.any(Date) as Date],
    tries: [
      { resend: 0, replyCode: 200 },
      { resend: 1, replyCode: 201, replyText: "Again" },
    ],
  });
  expect(await openJobs()).toEqual([]);
});

test("a Stuck event that is re-sent gets a fresh 5 tries", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { accountId, post, onlyDelivery, finished } = await sendTo([app.url]);
  await runWorker(QUICK_STUCK);
  await post();
  await finished();
  const { delivery } = await onlyDelivery();
  expect(delivery).toMatchObject({ state: "stuck", triesLeft: 0 });
  expect(app.requests).toHaveLength(5);

  expect(await resend(accountId, [delivery.id])).toBe(1);
  await until(() => app.requests.length === 10);
  await finished();
  const again = (await onlyDelivery()).delivery;
  expect(again).toMatchObject({ state: "stuck", triesLeft: 0 });
  expect(again.tries.map(({ resend }) => resend)).toEqual([
    0, 0, 0, 0, 0, 1, 1, 1, 1, 1,
  ]);
});

test("a Waiting event cannot be re-sent, and a second press does nothing", async () => {
  const app = apps.add();
  const { accountId, post, onlyDelivery, finished } = await sendTo([app.url]);
  await post();
  const { delivery } = await onlyDelivery();
  expect(await counts(accountId)).toEqual([]);
  expect(await resend(accountId, [delivery.id])).toBe(0);
  expect((await onlyDelivery()).delivery).toEqual(delivery);

  await runWorker();
  await finished();
  await worker?.stop();
  const both = await Promise.all([
    resend(accountId, [delivery.id]),
    resend(accountId, [delivery.id, delivery.id]),
  ]);
  expect(both.toSorted()).toEqual([0, 1]);
  expect((await onlyDelivery()).delivery.resentAt).toHaveLength(1);
  await runWorker();
  await finished();
  expect(app.requests).toHaveLength(2);
});

test("another account's event is never offered or re-sent", async () => {
  const [app, theirs] = [apps.add(), apps.add()];
  const riya = await sendTo([app.url]);
  const other = await sendTo([theirs.url]);
  await runWorker();
  await riya.post();
  await other.post();
  await Promise.all([riya.finished(), other.finished()]);
  const { event, delivery } = await other.onlyDelivery();

  expect(await counts(riya.accountId, {}, [event.id])).toEqual([]);
  expect(await askAndResend(riya.accountId, {}, [event.id])).toBe(0);
  expect(await resend(riya.accountId, [delivery.id])).toBe(0);
  expect((await other.onlyDelivery()).delivery).toEqual(delivery);
  expect(theirs.requests).toHaveLength(1);
});

test("60 events to 5 apps, 300 deliveries, are re-sent in one step, and each app gets each event exactly once more", async () => {
  const five = Array.from({ length: 5 }, () => apps.add());
  const { accountId, post, finished } = await sendTo(
    five.map(({ url }) => url),
  );
  await runWorker();
  for (let batch = 0; batch < 6; batch += 1)
    await Promise.all(Array.from({ length: 10 }, () => post()));
  await finished(30_000);

  expect(await counts(accountId)).toEqual(
    five.map((_, index) => [nameOfApp(index), 60]),
  );
  const started = Date.now();
  expect(await askAndResend(accountId)).toBe(300);
  console.log(`Re-sending 300 took ${String(Date.now() - started)} ms`);
  await finished(30_000);
  for (const { requests } of five) {
    const times = new Map<string, number>();
    for (const { eventId } of requests)
      times.set(eventId, (times.get(eventId) ?? 0) + 1);
    expect([...times.values()]).toEqual(Array(60).fill(2));
  }
}, 60_000);

test("one press re-sends everything that matches, however many that is", async () => {
  const many = Array.from({ length: 101 }, () => apps.add());
  const { accountId, post } = await sendTo(many.map(({ url }) => url));
  for (let batch = 0; batch < 10; batch += 1)
    await Promise.all(Array.from({ length: 10 }, () => post()));
  // Unticked and ticked again, they are all Not sent, and none of them has to go out first.
  const routes = await prisma.route.findMany({ where: { app: { accountId } } });
  for (const { appId, senderId } of routes) {
    await turnRouteOff(prisma, boss, accountId, appId, senderId);
    await turnRouteOn(prisma, boss, accountId, appId, senderId);
  }
  const waiting = () =>
    prisma.delivery.count({
      where: { state: "waiting", event: { accountId } },
    });
  expect(await waiting()).toBe(0);

  // The 100 events are read in parts of 7.
  const { eventsCountedAtOnce } = rules;
  rules.eventsCountedAtOnce = 7;
  try {
    expect(await counts(accountId)).toEqual(
      many.map((_, index) => [nameOfApp(index), 100]),
    );
  } finally {
    rules.eventsCountedAtOnce = eventsCountedAtOnce;
  }
  const started = Date.now();
  expect(await askAndResend(accountId)).toBe(10_100);
  console.log(`Re-sending 10,100 took ${String(Date.now() - started)} ms`);
  expect(await waiting()).toBe(10_100);
}, 120_000);

test("another account cannot press Re-send on a question", async () => {
  const [app, theirs] = [apps.add(), apps.add()];
  const riya = await sendTo([app.url]);
  const other = await sendTo([theirs.url]);
  await runWorker();
  await other.post();
  await other.finished();
  const { id } = await countResendable(prisma, other.accountId, {
    filters: {},
  });
  await expect(
    resendCounted(prisma, boss, riya.accountId, id),
  ).rejects.toThrow();
  expect((await other.onlyDelivery()).delivery.state).toBe("delivered");
});

test("a question that is cancelled, and one that nobody answers for a day, is forgotten", async () => {
  const app = apps.add();
  const other = await sendTo([]);
  const { accountId, post, finished } = await sendTo([app.url]);
  const ask = () => countResendable(prisma, accountId, { filters: {} });
  const saved = async () =>
    (await prisma.resendQuestion.findMany()).map(({ id }) => id);
  await runWorker();
  await post();
  await finished();

  const [cancelled, open] = [await ask(), await ask()];
  await cancelResend(prisma, other.accountId, cancelled.id);
  expect(await saved()).toHaveLength(2);
  await cancelResend(prisma, accountId, cancelled.id);
  expect(await saved()).toEqual([open.id]);

  await worker?.stop();
  await runWorker({
    secondsBetweenLooksForMessages: 1,
    resendQuestionClearedAfterSeconds: 5,
  });
  const fresh = await ask();
  await until(async () => !(await saved()).includes(open.id));
  await until(async () => !(await saved()).includes(fresh.id));
  expect(app.requests).toHaveLength(1);
}, 40_000);

test("a re-send that needs longer than one save may take still gets everything out", async () => {
  const app = apps.add();
  const { accountId, post, finished } = await sendTo([app.url]);
  await runWorker();
  for (let batch = 0; batch < 12; batch += 1)
    await Promise.all(Array.from({ length: 10 }, () => post()));
  await finished();
  // 120 jobs take 6 seconds, and a save is cut off after 5.
  await pool.query(`
    create function slow() returns trigger language plpgsql as $$ begin perform pg_sleep(0.05); return new; end $$;
    create trigger slow before insert on pgboss.job for each row execute function slow()`);
  const { deliveriesPerCatchUpStep } = rules;
  rules.deliveriesPerCatchUpStep = 50;
  try {
    expect(await askAndResend(accountId)).toBe(120);
  } finally {
    rules.deliveriesPerCatchUpStep = deliveriesPerCatchUpStep;
    await pool.query("drop function slow cascade");
  }
  await finished();
  expect(app.requests).toHaveLength(240);
}, 60_000);

test("an event re-sent into a paused route waits with the held ones and goes out when the route is back", async () => {
  const app = apps.add();
  const { accountId, post, onlyDelivery, finished, routeTo } = await sendTo([
    app.url,
  ]);
  await runWorker({
    secondsBetweenTries: [0, 0, 0, 0],
    secondsBetweenChecks: 2,
  });
  await post("delivered");
  await finished();
  const { delivery } = await onlyDelivery();
  app.switch = "failing";
  await post("held");
  await until(async () => (await routeTo(app.url)).state === "paused");

  expect(await resend(accountId, [delivery.id])).toBe(1);
  await until(async () => (await openJobs()).length === 1);
  expect(await routeTo(app.url)).toMatchObject({ state: "paused", held: 2 });
  const sent = () =>
    app.requests.filter(({ body }) => body.toString() === "delivered").length;
  expect(sent()).toBe(1);
  app.switch = "working";
  await finished();
  expect(sent()).toBe(2);
  expect((await routeTo(app.url)).state).toBe("sending");
});

test("a re-send into an app the owner paused is held until Resume, and the question says that the app is paused", async () => {
  const [paused, other] = [apps.add(), apps.add()];
  const { accountId, post, finished, events, routeTo } = await sendTo([
    paused.url,
    other.url,
  ]);
  await runWorker();
  await post();
  await finished();
  const press = [
    prisma,
    boss,
    accountId,
    (await routeTo(paused.url)).appId,
  ] as const;
  const isPaused = async () =>
    (await countResendable(prisma, accountId, { filters: {} })).apps.map(
      ({ app }) => app.isPausedByOwner,
    );
  expect(await isPaused()).toEqual([false, false]);
  await pauseApp(...press);
  expect(await isPaused()).toEqual([true, false]);

  expect(await askAndResend(accountId)).toBe(2);
  await until(async () => (await openJobs()).length === 0);
  expect(other.requests).toHaveLength(2);
  expect(paused.requests).toHaveLength(1);
  const [event] = await events();
  expect(event?.deliveries).toMatchObject([
    { state: "waiting", triesLeft: 5, tries: [{ resend: 0 }] },
    { state: "delivered" },
  ]);
  expect(await routeTo(paused.url)).toMatchObject({ waiting: 1 });

  await resumeApp(...press);
  await finished();
  expect(paused.requests).toHaveLength(2);
});

test("never more than 3 re-sends are open for each app", async () => {
  const app = apps.add();
  const { accountId, post, finished } = await sendTo([app.url]);
  const first = await runWorker();
  await Promise.all(Array.from({ length: 9 }, () => post()));
  await finished();
  await first.stop();
  app.mostOpen = 0;
  app.answer = () => ({ status: 200, afterMs: 1_000 });
  expect(await askAndResend(accountId)).toBe(9);
  await runWorker();
  await finished();
  expect(app.requests).toHaveLength(18);
  expect(app.mostOpen).toBe(3);
});

test("a re-sent event goes out behind an older one that is due and ahead of a newer one", async () => {
  const app = apps.add();
  app.answer = ({ body }) => ({
    status: body.toString() === "1" && app.requests.length === 1 ? 500 : 200,
  });
  const { accountId, post, events, finished } = await sendTo([app.url]);
  const changedRules = {
    secondsBetweenTries: [2, 2, 2, 2],
    openTriesPerApp: 1,
  };
  const firstWorker = await runWorker(changedRules);
  const deliveryOf = async (index: number) =>
    (await events())[index]?.deliveries[0];
  await post("1");
  await post("2");
  await until(async () => (await deliveryOf(1))?.state === "delivered");
  await firstWorker.stop();
  expect(app.requests).toHaveLength(2);
  await post("3");
  expect(await resend(accountId, [(await deliveryOf(1))?.id ?? ""])).toBe(1);
  await sleep(3_500);
  await runWorker(changedRules);
  await finished();
  expect(app.requests.map(({ body }) => body.toString())).toEqual([
    ...["1", "2"],
    ...["1", "2", "3"],
  ]);
}, 20_000);

test("a re-send of ticked events takes only what the filters show, and names each app with its events", async () => {
  const [orders, inventory] = [apps.add(), apps.add()];
  const { accountId, post, finished, routeTo } = await sendTo([
    orders.url,
    inventory.url,
  ]);
  orders.answer = ({ body }) => ({
    status: body.toString() === "bad" ? 500 : 200,
  });
  const { appId: ordersId } = await routeTo(orders.url);
  const { appId: inventoryId } = await routeTo(inventory.url);
  await updateApp(prisma, accountId, inventoryId, { name: "Inventory app" });
  await runWorker(QUICK_STUCK);
  for (const body of ["good", "bad", "bad"]) await post(body);
  await finished();
  const { events } = await findEvents(prisma, accountId, {}, 50);
  const ticked = events.slice(0, 1).map(({ id }) => id);

  expect(await counts(accountId)).toEqual([
    ["Orders app", 3],
    ["Inventory app", 3],
  ]);
  expect(await counts(accountId, { state: "stuck" })).toEqual([
    ["Orders app", 2],
  ]);
  expect(await counts(accountId, {}, ticked)).toEqual([
    ["Orders app", 1],
    ["Inventory app", 1],
  ]);
  expect(await counts(accountId, { senderId: randomUUID() })).toEqual([]);
  expect(await counts(accountId, {}, [])).toEqual([]);

  // The app of the menu decides, not the one that the list is filtered by.
  const { apps: other } = await countResendable(prisma, accountId, {
    filters: { appId: ordersId },
    toAppId: inventoryId,
  });
  expect(other).toMatchObject([{ app: { name: "Inventory app" }, count: 3 }]);
  const { apps: chosen } = await countResendable(prisma, accountId, {
    filters: {},
    exceptIds: ticked,
    toAppId: ordersId,
  });
  expect(chosen).toMatchObject([{ app: { name: "Orders app" }, count: 2 }]);

  const stuck: EventFilters = { state: "stuck" };
  expect(await askAndResend(accountId, stuck, ticked)).toBe(1);
  await until(() => orders.requests.length === 1 + 5 + 5 + 5);
  await finished();
  expect(inventory.requests).toHaveLength(3);
});

test("after Select all the button counts what will be sent to each app, without an unticked event that is gone", async () => {
  const [orders, inventory] = [apps.add(), apps.add()];
  const { accountId, post, finished, routeTo } = await sendTo([
    orders.url,
    inventory.url,
  ]);
  orders.answer = ({ body }) => ({
    status: body.toString() === "bad" ? 500 : 200,
  });
  const toOrders = await routeTo(orders.url);
  const { appId: inventoryId } = await routeTo(inventory.url);
  const worker = await runWorker(QUICK_STUCK);
  for (const body of ["good", "bad", "bad"]) await post(body);
  await finished();
  const one = { sender: "Stripe", isRouteOn: true };
  const [atOrders, atInventory] = [toOrders.appId, inventoryId].map(
    (appId) => ({ ...one, appId }),
  );
  const count = async (filters: EventFilters, exceptIds: string[] = []) => {
    const answer = await countTicked(prisma, accountId, { filters, exceptIds });
    const { deliveries } = answer;
    return {
      ...answer,
      deliveries: deliveries.toSorted((one, other) => one.count - other.count),
    };
  };
  const stuck = { ...atOrders, state: "stuck", count: 2 };
  const all = {
    ticked: 3,
    toAnyApp: 3,
    deliveries: [
      { ...atOrders, state: "delivered", count: 1 },
      stuck,
      { ...atInventory, state: "delivered", count: 3 },
    ],
  };
  expect(await count({})).toEqual(all);
  // The menu offers Inventory app also when the list is filtered by Orders app.
  expect(await count({ appId: toOrders.appId })).toEqual(all);
  expect(await count({ state: "stuck" })).toEqual({
    ticked: 2,
    toAnyApp: 2,
    deliveries: [stuck],
  });

  await worker.stop();
  const { events } = await findEvents(prisma, accountId, { state: "stuck" }, 9);
  const [unticked] = events;
  // Ticked one by one, for the ones that are no longer on the screen.
  expect(
    await countTicked(prisma, accountId, {
      filters: { state: "stuck" },
      eventIds: [unticked?.id ?? ""],
    }),
  ).toMatchObject({ ticked: 1, deliveries: [{ ...stuck, count: 1 }] });
  const id = unticked?.deliveries.find(({ state }) => state === "stuck")?.id;
  await resend(accountId, [id ?? ""]);
  // It is Waiting now, so it no longer matches. It must not be taken off a second time.
  expect(await count({ state: "stuck" }, [unticked?.id ?? ""])).toEqual({
    ticked: 1,
    toAnyApp: 1,
    deliveries: [{ ...stuck, count: 1 }],
  });
  expect(await count({}, [events[1]?.id ?? ""])).toMatchObject({
    ticked: 2,
    toAnyApp: 2,
  });

  await turnRouteOff(
    prisma,
    boss,
    accountId,
    toOrders.appId,
    toOrders.senderId,
  );
  expect(await count({ state: "stuck" })).toEqual({
    ticked: 1,
    toAnyApp: 0,
    deliveries: [{ ...stuck, isRouteOn: false, count: 1 }],
  });
});

test("a re-send of everything that matches takes nothing that finished after the question", async () => {
  const app = apps.add();
  const { accountId, post, finished, events } = await sendTo([app.url]);
  const resends = async () =>
    (await events()).map(({ deliveries: [one] }) => one?.resentAt.length);
  await runWorker();
  await post("asked about");
  await finished();
  const later = await askAndResend(accountId, {}, undefined, async () => {
    await post("later");
    await finished();
  });
  expect(later).toBe(1);
  await finished();
  expect(await resends()).toEqual([1, 0]);

  const inAnotherTab = await askAndResend(
    accountId,
    {},
    undefined,
    async () => {
      const [first] = await events();
      await resend(accountId, [first?.deliveries[0]?.id ?? ""]);
      await finished();
    },
  );
  expect(inAnotherTab).toBe(1);
  await finished();
  expect(await resends()).toEqual([2, 1]);
});

test("a re-send takes nothing that the question did not count, also when a sender is ticked again in between", async () => {
  const app = apps.add();
  const { accountId, post, addPoster, finished, routesTo } = await sendTo([
    app.url,
  ]);
  const postFromShopify = await addPoster("shopify");
  await postFromShopify("turned off");
  const [, shopify] = await routesTo(app.url);
  const { appId = "", senderId = "" } = shopify ?? {};
  await turnRouteOff(prisma, boss, accountId, appId, senderId);
  await runWorker();
  await post("asked about");
  await finished();

  expect(await counts(accountId)).toEqual([["Orders app", 1]]);
  expect(
    await askAndResend(accountId, {}, undefined, () =>
      turnRouteOn(prisma, boss, accountId, appId, senderId),
    ),
  ).toBe(1);
  await finished();
  expect(app.requests.map(({ body }) => body.toString())).toEqual([
    "asked about",
    "asked about",
  ]);
});

test("a Not sent event can be re-sent only while its route is on", async () => {
  const app = apps.add();
  const { accountId, post, onlyDelivery, finished, routeTo } = await sendTo([
    app.url,
  ]);
  await post();
  const { delivery } = await onlyDelivery();
  const { appId, senderId } = await routeTo(app.url);
  await turnRouteOff(prisma, boss, accountId, appId, senderId);

  await runWorker();
  expect(await counts(accountId)).toEqual([]);
  expect(await resend(accountId, [delivery.id])).toBe(0);
  expect((await onlyDelivery()).delivery.state).toBe("not_sent");
  await turnRouteOn(prisma, boss, accountId, appId, senderId);
  expect(await counts(accountId)).toEqual([["Orders app", 1]]);
  expect(await resend(accountId, [delivery.id])).toBe(1);
  await finished();
  expect(app.requests).toHaveLength(1);
  expect((await onlyDelivery()).delivery.state).toBe("delivered");
});

/** The event "bad" pauses its route, a check with "good" ends the pause, and then "bad" gets Stuck by itself. */
async function getStuckInOutage({
  post,
  onlyRoute,
  stateOfBad,
}: {
  post: (body: string) => Promise<void>;
  onlyRoute: () => Promise<{ state: string }>;
  stateOfBad: () => Promise<string | undefined>;
}) {
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
  });
  await post("bad");
  await until(async () => (await onlyRoute()).state === "paused");
  await post("good");
  await until(async () => (await onlyRoute()).state === "sending");
  // A success between its failures keeps the route from being paused again.
  while ((await stateOfBad()) === "waiting") {
    await post("good");
    await sleep(200);
  }
  expect(await stateOfBad()).toBe("stuck");
}

test("a Stuck event that is re-sent and held in a later outage leaves the record of the old outage as it was", async () => {
  const app = apps.add();
  app.answer = ({ body }) => ({
    status: body.toString() === "bad" ? 500 : 200,
  });
  const { accountId, post, events, finished, routeTo, outagesOf } =
    await sendTo([app.url]);
  const bad = async () => (await events())[0]?.deliveries[0];
  await getStuckInOutage({
    post,
    onlyRoute: () => routeTo(app.url),
    stateOfBad: async () => (await bad())?.state,
  });
  await finished();
  await until(async () => (await outagesOf(app.url)).open === null);
  const [old] = (await outagesOf(app.url)).last24Hours;
  const { id: oldId = "", waited } = old ?? {};
  const before = await findOutage(prisma, accountId, oldId);
  expect(before).toMatchObject({ waited: 2, delivered: 1, stuck: 1 });
  expect(waited).toBe(2);
  expect(before?.steps[1]?.text).toContain("3 failed tries in a row");

  expect(await resend(accountId, [(await bad())?.id ?? ""])).toBe(1);
  expect(await findOutage(prisma, accountId, oldId)).toEqual(before);
  await until(async () => (await outagesOf(app.url)).open !== null);
  const { open: later } = await outagesOf(app.url);
  const resentAt = Number((await bad())?.resentAt[0]);
  expect(later).toMatchObject({ waited: 1, waiting: 1, stuck: 0 });
  expect(Number(later?.startedAt)).toBeGreaterThanOrEqual(resentAt);
  expect(Number(later?.steps[0]?.at)).toBeGreaterThanOrEqual(resentAt);
  expect(await findOutage(prisma, accountId, oldId)).toEqual(before);

  app.answer = undefined;
  await finished();
  await until(async () => (await outagesOf(app.url)).open === null);
  expect((await outagesOf(app.url)).last24Hours).toMatchObject([
    { id: later?.id, waited: 1, delivered: 1, stuck: 0 },
    { id: oldId, waited: 2, delivered: 1, stuck: 1 },
  ]);
  expect(await findOutage(prisma, accountId, oldId)).toEqual(before);
}, 30_000);

test("a Stuck event that is re-sent and held again in the same open outage counts once in it", async () => {
  const app = apps.add();
  const failing = new Set(["bad", "from Shopify"]);
  app.answer = ({ body }) => ({
    status: failing.has(body.toString()) ? 500 : 200,
  });
  const { accountId, post, addPoster, events, finished, routesTo, outagesOf } =
    await sendTo([app.url]);
  const postFromShopify = await addPoster("shopify");
  const stripeRoute = async () => {
    const [route] = await routesTo(app.url);
    if (!route) throw new Error("There is no route");
    return route;
  };
  const bad = async () => (await events())[1]?.deliveries[0];
  // Shopify's route is paused all along, which keeps the outage open.
  await postFromShopify("from Shopify");
  await getStuckInOutage({
    post,
    onlyRoute: stripeRoute,
    stateOfBad: async () => (await bad())?.state,
  });
  const { open } = await outagesOf(app.url);
  expect(open).toMatchObject({ waited: 3, waiting: 1, delivered: 1, stuck: 1 });

  expect(await resend(accountId, [(await bad())?.id ?? ""])).toBe(1);
  await until(async () => (await stripeRoute()).state === "paused");
  const again = (await outagesOf(app.url)).open;
  expect(again).toMatchObject({
    id: open?.id,
    waited: 3,
    waiting: 2,
    delivered: 1,
    stuck: 0,
  });
  // Both times that "bad" paused its route are told.
  expect(
    again?.steps.filter(({ text }) => text.includes("We paused Stripe")),
  ).toHaveLength(2);

  failing.clear();
  await finished();
  await until(async () => (await outagesOf(app.url)).open === null);
  expect((await outagesOf(app.url)).last24Hours).toMatchObject([
    { id: open?.id, waited: 3, delivered: 3, stuck: 0 },
  ]);
}, 30_000);

/** The steps of a catch-up after its first come an hour later, so it goes on for as long as this runs. */
async function whileCatchUpWaits(run: () => Promise<void>) {
  await pool.query(`
    create function come_later() returns trigger language plpgsql as $$ begin new.start_after = now() + interval '1 hour'; return new; end $$;
    create trigger come_later before insert on pgboss.job for each row
      when (new.data ? 'catchUpAfter') execute function come_later()`);
  try {
    await run();
  } finally {
    await pool.query("drop function come_later cascade");
  }
}

test("an old event joins the outage when it is re-sent during the pause, and not when it is re-sent during the catch-up", async () => {
  const app = apps.add();
  app.answer = ({ body }) => ({
    status: body.toString() === "bad" ? 500 : 200,
  });
  const { accountId, post, events, finished, routeTo, outagesOf } =
    await sendTo([app.url]);
  const changedRules = {
    secondsBetweenTries: [4, 1, 1, 1],
    secondsBetweenChecks: 3,
    deliveriesPerCatchUpStep: 1,
  };
  const firstWorker = await runWorker(changedRules);
  const idOf = async (index: number) =>
    (await events())[index]?.deliveries[0]?.id ?? "";
  for (const body of ["bad", "bad"]) await post(body);
  await until(() => app.requests.length === 2);
  for (const body of ["old", "old", "old"]) await post(body);
  await until(async () =>
    (await events())
      .slice(2)
      .every(({ deliveries: [one] }) => one?.state === "delivered"),
  );
  await until(async () => (await routeTo(app.url)).state === "paused");
  for (const body of ["held", "held"]) await post(body);
  expect(await resend(accountId, [await idOf(2)])).toBe(1);
  await until(async () => (await outagesOf(app.url)).open?.waited === 5);

  await whileCatchUpWaits(async () => {
    app.answer = undefined;
    await until(async () => (await routeTo(app.url)).state === "sending");
    // This one goes out by its own job before the next step.
    expect(await resend(accountId, [await idOf(3)])).toBe(1);
    await until(
      async () => (await events())[3]?.deliveries[0]?.state === "delivered",
    );
    expect((await outagesOf(app.url)).open).toMatchObject({ waited: 5 });
    // And this one still waits when the next steps come, because its own job comes an hour later.
    await firstWorker.stop();
    expect(await resend(accountId, [await idOf(4)])).toBe(1);
    await pool.query(
      "update pgboss.job set start_after = now() + interval '1 hour' where data ->> 'deliveryId' = $1",
      [await idOf(4)],
    );
  });
  await pool.query(
    "update pgboss.job set start_after = now() where data ? 'catchUpAfter' and state = 'created'",
  );
  await runWorker(changedRules);
  await until(async () => (await routeTo(app.url)).outageId === null);
  await pool.query(
    "update pgboss.job set start_after = now() where state = 'created'",
  );
  await finished();
  expect((await outagesOf(app.url)).last24Hours).toMatchObject([
    { waited: 5, delivered: 5 },
  ]);
}, 40_000);

test("an old event that is re-sent during the catch-up is not in the outage when its sender is unticked then", async () => {
  const app = apps.add();
  const { accountId, post, events, finished, routeTo, outagesOf } =
    await sendTo([app.url]);
  const firstWorker = await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
    deliveriesPerCatchUpStep: 1,
  });
  await post("old");
  await finished();
  app.switch = "failing";
  await post("held");
  await until(async () => (await routeTo(app.url)).state === "paused");
  for (const body of ["held", "held"]) await post(body);
  await until(async () => (await outagesOf(app.url)).open?.waited === 3);
  await whileCatchUpWaits(async () => {
    app.switch = "working";
    await until(async () => (await routeTo(app.url)).state === "sending");
    await firstWorker.stop();
    const old = (await events())[0]?.deliveries[0];
    expect(await resend(accountId, [old?.id ?? ""])).toBe(1);
    const { appId, senderId } = await routeTo(app.url);
    await turnRouteOff(prisma, boss, accountId, appId, senderId);
  });
  expect((await events())[0]?.deliveries[0]?.state).toBe("not_sent");
  expect(await outagesOf(app.url)).toMatchObject({
    open: null,
    last24Hours: [{ waited: 3 }],
  });
}, 30_000);

test("the worker still sends when the dashboard goes silent while it saves a re-send", async () => {
  const app = apps.add();
  const { accountId, post, events, finished } = await sendTo([app.url]);
  await runWorker();
  await post("1");
  await finished();
  const [first] = await events();
  // The route is locked by then, and nothing more is heard until the next event has been sent.
  let endSilence: (error: Error) => void = () => undefined;
  const silence = new Promise<never>((_, reject) => {
    endSilence = reject;
  });
  const silent = vi.spyOn(boss, "insert").mockReturnValue(silence);
  try {
    const resending = expect(
      resend(
        accountId,
        (first?.deliveries ?? []).map(({ id }) => id),
      ),
    ).rejects.toThrow();
    await until(() => silent.mock.calls.length === 1);
    await post("2");
    // Without a limit on the silence the route stays locked for 5 seconds.
    await until(() => app.requests.length === 2, 3_500);
    endSilence(new Error("The dashboard is gone"));
    await resending;
  } finally {
    silent.mockRestore();
  }
  // Nothing of the re-send was saved.
  expect((await events())[0]?.deliveries).toEqual(first?.deliveries);
}, 20_000);
