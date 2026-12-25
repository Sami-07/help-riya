import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import { endOutageIfOver, findOutage, findOutages } from "database/outage";
import { apps, pool, prisma, runWorker, sendTo, until } from "./event-path.ts";

const payment = (email?: string) =>
  JSON.stringify({ data: { object: { receipt_email: email } } });

test("three failures in a row open one outage, and it is over once everything that waited is delivered", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, onlyDelivery, finished, routeTo, outagesOf } = await sendTo([
    app.url,
  ]);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 2,
  });
  await post(payment("asha@shop.in"));
  await until(async () => (await routeTo(app.url)).state === "paused");

  const { pausedAt } = await routeTo(app.url);
  const [firstTry] = (await onlyDelivery()).delivery.tries;
  const { open, last24Hours } = await outagesOf(app.url);
  expect(open).toMatchObject({
    app: { name: "Orders app" },
    startedAt: firstTry?.startedAt,
    pausedAt,
    endedAt: null,
    waited: 1,
    waiting: 1,
    delivered: 0,
    stuck: 0,
  });
  expect(last24Hours).toHaveLength(1);

  app.switch = "working";
  await finished();
  await until(async () => (await outagesOf(app.url)).open === null);
  const [over, ...others] = (await outagesOf(app.url)).last24Hours;
  expect(others).toEqual([]);
  expect(over).toMatchObject({
    id: open?.id,
    startedAt: firstTry?.startedAt,
    pausedAt,
    waited: 1,
    waiting: 0,
    delivered: 1,
    stuck: 0,
  });
  const { delivery } = await onlyDelivery();
  expect(over?.endedAt?.getTime()).toBeGreaterThanOrEqual(
    delivery.finishedAt?.getTime() ?? Infinity,
  );
  expect(over?.lastedMs).toBe(
    Number(over?.endedAt) - Number(firstTry?.startedAt),
  );
});

test("events whose turn had not come up before the app answered waited too, and one that arrives later did not", async () => {
  const app = apps.add();
  app.answer = ({ body }) =>
    body.toString() === "from Shopify"
      ? { status: 200, afterMs: 1_500 }
      : { status: 500 };
  const { post, addPoster, finished, routesTo, outagesOf } = await sendTo([
    app.url,
  ]);
  const postFromShopify = await addPoster("shopify");
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 3,
    // The events from Shopify are in front of the ones from Stripe that come after them.
    openTriesPerApp: 1,
    deliveriesPerCatchUpStep: 2,
  });
  await post("1");
  await until(async () => (await outagesOf(app.url)).open !== null);
  for (let sent = 0; sent < 4; sent += 1) await postFromShopify("from Shopify");
  for (const body of ["2", "3", "4"]) await post(body);
  expect((await outagesOf(app.url)).open).toMatchObject({
    waited: 4,
    waiting: 4,
  });
  app.answer = ({ body }) =>
    body.toString() === "from Shopify"
      ? { status: 200, afterMs: 1_500 }
      : { status: 200 };
  await until(async () => (await routesTo(app.url))[0]?.state === "sending");
  await post("new");
  await finished();
  await until(async () => (await outagesOf(app.url)).open === null);

  expect((await outagesOf(app.url)).last24Hours).toMatchObject([
    { waited: 4, delivered: 4 },
  ]);
}, 25_000);

test("two routes of one app that fail at overlapping times are one outage, from the first failure until neither is failing", async () => {
  const app = apps.add();
  const failing = new Set(["from Stripe"]);
  app.answer = ({ body }) => ({
    status: failing.has(body.toString()) ? 500 : 200,
  });
  const { post, addPoster, events, finished, routesTo, outagesOf } =
    await sendTo([app.url]);
  const postFromShopify = await addPoster("shopify");
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
  });
  await post("from Stripe");
  await until(async () => (await outagesOf(app.url)).open !== null);
  const { open } = await outagesOf(app.url);

  failing.add("from Shopify");
  for (let sent = 0; sent < 2; sent += 1) await postFromShopify("from Shopify");
  await until(async () => (await routesTo(app.url))[1]?.state === "paused");
  failing.delete("from Stripe");
  await until(async () => (await routesTo(app.url))[0]?.state === "sending");
  await until(async () => (await outagesOf(app.url)).open?.delivered === 1);
  expect(await outagesOf(app.url)).toMatchObject({
    open: { id: open?.id, waited: 3, waiting: 2 },
    last24Hours: [{ id: open?.id }],
  });

  failing.clear();
  await finished();
  await until(async () => (await outagesOf(app.url)).open === null);
  const { last24Hours } = await outagesOf(app.url);
  const deliveries = (await events()).flatMap((event) => event.deliveries);
  expect(last24Hours).toMatchObject([
    {
      id: open?.id,
      startedAt: deliveries[0]?.tries[0]?.startedAt,
      pausedAt: open?.pausedAt,
      waited: 3,
      delivered: 3,
    },
  ]);
  expect(last24Hours[0]?.endedAt?.getTime()).toBeGreaterThanOrEqual(
    Math.max(...deliveries.map(({ finishedAt }) => Number(finishedAt))),
  );
}, 25_000);

test("two routes paused at the same moment, and their last deliveries finished at the same moment, are one outage that ends", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, addPoster, routesTo, finished, outagesOf } = await sendTo([
    app.url,
  ]);
  const postFromShopify = await addPoster("shopify");
  const running = await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 2,
  });
  // Every step that pauses a route or delivers an event is committed half a second after its last change.
  await pool.query(`
    create function slow() returns trigger language plpgsql as $$ begin perform pg_sleep(0.5); return new; end $$;
    create constraint trigger slow after update on "Route" deferrable initially deferred for each row
      when (new.state = 'paused' and old.state <> 'paused') execute function slow();
    create constraint trigger slow after update on "Delivery" deferrable initially deferred for each row
      when (new.state = 'delivered') execute function slow()`);
  try {
    await Promise.all([post("1"), postFromShopify("2")]);
    await until(async () =>
      (await routesTo(app.url)).every(({ state }) => state === "paused"),
    );
    expect((await outagesOf(app.url)).last24Hours).toMatchObject([
      { endedAt: null, waited: 2 },
    ]);
    app.switch = "working";
    await finished();
    await until(async () => (await outagesOf(app.url)).open === null);
  } finally {
    await pool.query("drop function slow cascade");
  }
  expect((await outagesOf(app.url)).last24Hours).toMatchObject([
    { waited: 2, delivered: 2 },
  ]);
  expect(running.errors()).toBe("");
}, 20_000);

test("the database refuses a second open outage for the same app", async () => {
  const app = apps.add();
  await sendTo([app.url]);
  const { id: appId } = await prisma.app.findFirstOrThrow({
    where: { url: app.url },
  });
  const open = { appId, startedAt: new Date(), pausedAt: new Date() };
  await prisma.outage.create({ data: { ...open, endedAt: new Date() } });
  const { id } = await prisma.outage.create({ data: open });
  await expect(prisma.outage.create({ data: open })).rejects.toThrow(
    "Unique constraint failed",
  );
  await prisma.outage.update({ where: { id }, data: { endedAt: new Date() } });
});

test("an event that gets Stuck during the catch-up keeps the outage open until then, and lets it end", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, events, finished, routeTo, outagesOf } = await sendTo([
    app.url,
  ]);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
  });
  await post("1");
  await until(async () => (await routeTo(app.url)).state === "paused");
  for (const body of ["bad", "3", "4"]) await post(body);
  app.answer = ({ body }) => ({
    status: body.toString() === "bad" ? 500 : 200,
  });
  await until(async () => (await outagesOf(app.url)).open?.delivered === 3);
  expect((await routeTo(app.url)).state).toBe("sending");
  expect((await outagesOf(app.url)).open).toMatchObject({
    endedAt: null,
    waiting: 1,
  });
  // A success between its failures keeps the route from being paused again.
  while ((await events())[1]?.deliveries[0]?.state === "waiting") {
    await post("good");
    await sleep(200);
  }
  await finished();
  await until(async () => (await outagesOf(app.url)).open === null);

  const stuck = (await events())[1]?.deliveries[0];
  expect(stuck?.state).toBe("stuck");
  const { last24Hours } = await outagesOf(app.url);
  expect(last24Hours).toMatchObject([
    { waited: 4, waiting: 0, delivered: 3, stuck: 1 },
  ]);
  expect(last24Hours[0]?.endedAt?.getTime()).toBeGreaterThanOrEqual(
    stuck?.finishedAt?.getTime() ?? Infinity,
  );
}, 25_000);

test("a route that is paused again during the catch-up stays in the same outage", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, finished, routeTo, outagesOf } = await sendTo([app.url]);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
    openTriesPerApp: 1,
  });
  await post("1");
  await until(async () => (await routeTo(app.url)).state === "paused");
  const { open } = await outagesOf(app.url);
  for (let number = 2; number <= 8; number += 1) await post(String(number));
  let answered = 0;
  app.answer = () => ({ status: (answered += 1) <= 3 ? 200 : 500 });
  await until(async () => (await routeTo(app.url)).pauseNumber === 2);
  expect(await outagesOf(app.url)).toMatchObject({
    open: { ...pick(open), waited: 8, delivered: 3, waiting: 5 },
    last24Hours: [{ id: open?.id }],
  });

  app.answer = undefined;
  app.switch = "working";
  await finished();
  await until(async () => (await outagesOf(app.url)).open === null);
  expect((await outagesOf(app.url)).last24Hours).toMatchObject([
    { ...pick(open), waited: 8, delivered: 8 },
  ]);
}, 25_000);

const pick = (
  outage: { id: string; startedAt: Date; pausedAt: Date } | null,
) => ({
  id: outage?.id,
  startedAt: outage?.startedAt,
  pausedAt: outage?.pausedAt,
});

test("turning a sender off for a failing app, which makes its waiting events Not sent, ends the outage", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, routeTo, outagesOf } = await sendTo([app.url]);
  const running = await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 600,
  });
  await post("1");
  await until(async () => (await routeTo(app.url)).state === "paused");
  await post("2");
  await until(async () => (await outagesOf(app.url)).open?.waited === 2);
  await running.stop();
  const { id: routeId, outageId } = await routeTo(app.url);

  // The owner's checkbox comes with the app's page. Until then the test writes what it will write, one part at a time.
  for (const { id } of await prisma.delivery.findMany({ where: { routeId } })) {
    expect((await outagesOf(app.url)).open).not.toBeNull();
    await prisma.$transaction(async (tx) => {
      await tx.delivery.update({
        where: { id },
        data: { state: "not_sent", finishedAt: new Date(), jobId: null },
      });
      await endOutageIfOver(tx, outageId);
    });
  }
  expect((await outagesOf(app.url)).open).toMatchObject({ waiting: 0 });
  await prisma.$transaction(async (tx) => {
    await tx.route.update({ where: { id: routeId }, data: { isOn: false } });
    await endOutageIfOver(tx, outageId);
  });
  expect((await outagesOf(app.url)).open).toBeNull();
  expect((await outagesOf(app.url)).last24Hours).toMatchObject([
    { waited: 2, waiting: 0, delivered: 0, stuck: 0 },
  ]);
});

test("a pause the owner made by hand opens no outage", async () => {
  const app = apps.add();
  const { post, finished, outagesOf } = await sendTo([app.url]);
  // The owner's button comes with the app's page. Until then the test writes what it will write.
  await prisma.app.updateMany({
    where: { url: app.url },
    data: { pausedByOwnerAt: new Date() },
  });
  await runWorker();
  await post();
  await finished();
  expect(await outagesOf(app.url)).toEqual({ open: null, last24Hours: [] });
});

test("two apps that fail at once have two outages, and each counts only its own deliveries", async () => {
  const [orders, analytics] = [apps.add(), apps.add()];
  orders.switch = "failing";
  analytics.switch = "failing";
  const { post, finished, outagesOf } = await sendTo([
    orders.url,
    analytics.url,
  ]);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
  });
  await post("1");
  const bothOpen = async () =>
    (await outagesOf(orders.url)).open !== null &&
    (await outagesOf(analytics.url)).open !== null;
  await until(bothOpen);
  orders.switch = "working";
  await until(async () => (await outagesOf(orders.url)).open === null);
  for (const body of ["2", "3"]) await post(body);
  await until(async () => (await outagesOf(analytics.url)).open?.waited === 3);
  analytics.switch = "working";
  await finished();
  await until(async () => (await outagesOf(analytics.url)).open === null);

  const [ofOrders, ofAnalytics] = [
    (await outagesOf(orders.url)).last24Hours,
    (await outagesOf(analytics.url)).last24Hours,
  ];
  expect(ofOrders).toMatchObject([{ waited: 1, delivered: 1 }]);
  expect(ofAnalytics).toMatchObject([{ waited: 3, delivered: 3 }]);
  expect(ofOrders[0]?.id).not.toBe(ofAnalytics[0]?.id);
}, 20_000);

test("the count of customers says how many the events that waited belong to, and when it cannot know", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, addPoster, routesTo, finished, outagesOf } = await sendTo([
    app.url,
  ]);
  const postFromShopify = await addPoster("shopify");
  const postFromGitHub = await addPoster("github");
  const postFromOther = await addPoster("other");
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 2,
  });
  const order = (email: string) => JSON.stringify({ email });
  const customers = async () => (await outagesOf(app.url)).open?.customers;

  // GitHub's events say nothing about customers, also when an email is in them.
  await postFromGitHub(order("arjun@shop.in"));
  await until(async () => (await outagesOf(app.url)).open?.waited === 1);
  expect(await customers()).toEqual({
    known: 0,
    eventsWithNoEmail: 0,
    sentence: "1 event waited.",
  });

  for (let sent = 0; sent < 19; sent += 1)
    await post(payment(`customer${String(sent)}@example.com`));
  // The same customers again, one of them written in another way.
  for (let sent = 0; sent < 10; sent += 1)
    await postFromShopify(order(`Customer${String(sent)}@example.com`));
  await postFromGitHub("{}");
  await until(async () =>
    (await routesTo(app.url))
      .slice(0, 3)
      .every(({ state }) => state === "paused"),
  );
  await until(async () => (await outagesOf(app.url)).open?.waited === 31);
  expect(await customers()).toEqual({
    known: 19,
    eventsWithNoEmail: 0,
    sentence: "31 events waited. They belong to 19 customers.",
  });

  await post(payment());
  await until(async () => (await outagesOf(app.url)).open?.waited === 32);
  expect((await customers())?.sentence).toBe(
    "32 events waited. They belong to at least 19 customers. 1 event has no email, so we can't tell whose it is.",
  );
  // An email in an event from a sender of the kind Other is not read.
  await postFromOther(order("asha@shop.in"));
  await until(async () => (await outagesOf(app.url)).open?.waited === 33);
  expect(await customers()).toEqual({
    known: 19,
    eventsWithNoEmail: 2,
    sentence:
      "33 events waited. They belong to at least 19 customers. 2 events have no email, so we can't tell whose they are.",
  });

  app.switch = "working";
  await finished();
  await until(async () => (await outagesOf(app.url)).open === null);
  expect((await outagesOf(app.url)).last24Hours).toMatchObject([
    { waited: 33, delivered: 33, customers: { known: 19 } },
  ]);
}, 25_000);

test("the steps of an outage tell in time order when we paused, what each check got back and when it was over", async () => {
  const app = apps.add();
  app.answer = () => ({ status: 503, body: "Back soon" });
  const { post, addPoster, events, finished, outagesOf, accountId } =
    await sendTo([app.url]);
  const postFromShopify = await addPoster("shopify");
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 4,
    replyWaitSeconds: 0.5,
  });
  await post(payment("asha@shop.in"));
  await until(async () => (await outagesOf(app.url)).open !== null);
  await postFromShopify();
  await until(async () => (await outagesOf(app.url)).open?.steps.length === 2);
  expect((await outagesOf(app.url)).open?.lastReply).toMatchObject({
    replyCode: 503,
    replyText: "Back soon",
  });
  // The first check gets no answer in time. The next ones come 2 seconds later or more.
  app.answer = () => ({ status: 200, afterMs: 10_000 });
  await until(async () => (await outagesOf(app.url)).open?.steps.length === 3);
  app.answer = undefined;
  await finished();
  await until(async () => (await outagesOf(app.url)).open === null);

  const [{ id } = { id: "" }] = (await outagesOf(app.url)).last24Hours;
  const outage = await findOutage(prisma, accountId, id);
  expect(outage?.steps.map(({ text }) => text)).toEqual([
    "3 failed tries in a row. We paused Stripe → Orders app and started holding its events.",
    "3 failed tries in a row. We paused Shopify → Orders app and started holding its events.",
    "We tried Stripe → Orders app again. The app's reply: no answer within 0.5 seconds.",
    "We tried Shopify → Orders app again. The app's reply: 200 OK. The events we held started going out.",
    "We tried Stripe → Orders app again. The app's reply: 200 OK. The events we held started going out.",
    "Everything that waited was dealt with.",
  ]);
  const times = outage?.steps.map(({ at }) => at.getTime()) ?? [];
  expect(times).toEqual(times.toSorted((one, other) => one - other));
  const finishes = (await events()).map(({ deliveries: [one] }) =>
    one?.tries.slice(2).map(({ finishedAt }) => finishedAt),
  );
  expect(outage?.steps.slice(0, -1).map(({ at }) => at)).toEqual([
    finishes[0]?.[0],
    finishes[1]?.[0],
    finishes[0]?.[1],
    finishes[1]?.[1],
    finishes[0]?.[2],
  ]);
  expect(outage?.steps.at(-1)?.at).toEqual(outage?.endedAt);
  // What the app answered while it failed, not the answer that ended it.
  expect(outage?.lastReply?.reason).toBe("no answer within 0.5 seconds");
  expect(outage?.events).toMatchObject([
    {
      customerEmail: "asha@shop.in",
      sender: { name: "Stripe" },
      delivery: { state: "delivered" },
    },
    {
      customerEmail: null,
      sender: { name: "Shopify" },
      delivery: { state: "delivered" },
    },
  ]);
}, 25_000);

test("a check that was lost with our worker is a step as well", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, finished, outagesOf } = await sendTo([app.url]);
  const rules = {
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
  };
  const first = await runWorker(rules);
  await post();
  await until(async () => (await outagesOf(app.url)).open !== null);
  app.answer = () => ({ status: 200, afterMs: 60_000 });
  await until(() => app.open === 1);
  await first.kill();
  app.answer = undefined;
  app.switch = "working";
  await runWorker(rules);
  await finished(30_000);
  await until(async () => (await outagesOf(app.url)).open === null);

  const [outage] = (await outagesOf(app.url)).last24Hours;
  expect(outage?.steps.map(({ text }) => text)).toContain(
    "Another try of Stripe → Orders app. No reply recorded. Our worker restarted.",
  );
}, 45_000);

test("the outages of an app are the open one and those of the last 24 hours, and another account sees none of them", async () => {
  const app = apps.add();
  const { outagesOf, accountId } = await sendTo([app.url]);
  const stranger = await sendTo([]);
  const { id: appId } = await prisma.app.findFirstOrThrow({
    where: { url: app.url },
  });
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);
  const add = async (startedAt: Date, endedAt: Date) => {
    const data = { appId, startedAt, pausedAt: startedAt, endedAt };
    return (await prisma.outage.create({ data })).id;
  };
  await add(hoursAgo(27), hoursAgo(25));
  const overnight = await add(hoursAgo(26), hoursAgo(23));
  const recent = await add(hoursAgo(2), hoursAgo(1));

  const { open, last24Hours } = await outagesOf(app.url);
  expect(open).toBeNull();
  expect(last24Hours.map(({ id }) => id)).toEqual([recent, overnight]);
  expect(await findOutage(prisma, accountId, recent)).toMatchObject({
    lastedMs: 3_600_000,
  });
  expect(await findOutage(prisma, stranger.accountId, recent)).toBeNull();
  expect(await findOutages(prisma, stranger.accountId, appId)).toEqual({
    open: null,
    last24Hours: [],
  });
});
