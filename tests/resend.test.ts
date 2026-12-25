import { randomUUID } from "node:crypto";
import { findEvents, type EventFilters } from "database/events";
import { openQueue } from "database/open-queue";
import { findResendable, resendDeliveries } from "database/resend";
import { rules } from "database/rules";
import { afterAll, expect, test } from "vitest";
import {
  apps,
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

/** What "Re-send" would send for the ticked events, or for every one that matches. */
const resendable = (
  accountId: string,
  filters: EventFilters = {},
  eventIds?: string[],
) => findResendable(prisma, accountId, filters, eventIds);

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
  expect(await resendable(accountId)).toEqual([]);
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

  expect(await resendable(riya.accountId, {}, [event.id])).toEqual([]);
  expect(await resend(riya.accountId, [delivery.id])).toBe(0);
  expect((await other.onlyDelivery()).delivery).toEqual(delivery);
  expect(theirs.requests).toHaveLength(1);
});

test("300 events are re-sent in one step, and each app gets each of them exactly once more", async () => {
  const five = Array.from({ length: 5 }, () => apps.add());
  const { accountId, post, finished } = await sendTo(
    five.map(({ url }) => url),
  );
  await runWorker();
  for (let batch = 0; batch < 6; batch += 1)
    await Promise.all(Array.from({ length: 10 }, () => post()));
  await finished(30_000);

  const offered = await resendable(accountId);
  expect(offered.map(({ deliveryIds }) => deliveryIds.length)).toEqual([
    60, 60, 60, 60, 60,
  ]);
  const started = Date.now();
  expect(
    await resend(
      accountId,
      offered.flatMap(({ deliveryIds }) => deliveryIds),
    ),
  ).toBe(300);
  console.log(`Re-sending 300 took ${String(Date.now() - started)} ms`);
  await finished(30_000);
  for (const { requests } of five) {
    const times = new Map<string, number>();
    for (const { eventId } of requests)
      times.set(eventId, (times.get(eventId) ?? 0) + 1);
    expect([...times.values()]).toEqual(Array(60).fill(2));
  }
}, 60_000);

test("a re-send that needs longer than one save may take still gets everything out", async () => {
  const app = apps.add();
  const { accountId, post, finished } = await sendTo([app.url]);
  await runWorker();
  for (let batch = 0; batch < 12; batch += 1)
    await Promise.all(Array.from({ length: 10 }, () => post()));
  await finished();
  const [offered] = await resendable(accountId);
  // 120 jobs take 6 seconds, and a save is cut off after 5.
  await pool.query(`
    create function slow() returns trigger language plpgsql as $$ begin perform pg_sleep(0.05); return new; end $$;
    create trigger slow before insert on pgboss.job for each row execute function slow()`);
  const { deliveriesPerCatchUpStep } = rules;
  rules.deliveriesPerCatchUpStep = 50;
  try {
    expect(await resend(accountId, offered?.deliveryIds ?? [])).toBe(120);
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

test("a re-send of ticked events takes only what the filters show, and names each app with its events", async () => {
  const [orders, inventory] = [apps.add(), apps.add()];
  const { accountId, post, finished } = await sendTo([
    orders.url,
    inventory.url,
  ]);
  orders.answer = ({ body }) => ({
    status: body.toString() === "bad" ? 500 : 200,
  });
  await prisma.app.updateMany({
    where: { url: orders.url },
    data: { name: "Orders app" },
  });
  await prisma.app.updateMany({
    where: { url: inventory.url },
    data: { name: "Inventory app" },
  });
  await runWorker(QUICK_STUCK);
  for (const body of ["good", "bad", "bad"]) await post(body);
  await finished();
  const { events } = await findEvents(prisma, accountId, {}, 50);
  const [ticked] = events.map(({ id }) => id);

  const counts = async (filters: EventFilters, eventIds?: string[]) =>
    (await resendable(accountId, filters, eventIds)).map(
      ({ app, deliveryIds }) => [app.name, deliveryIds.length],
    );
  expect(await counts({})).toEqual([
    ["Orders app", 3],
    ["Inventory app", 3],
  ]);
  expect(await counts({ state: "stuck" })).toEqual([["Orders app", 2]]);
  expect(await counts({}, [ticked ?? ""])).toEqual([
    ["Orders app", 1],
    ["Inventory app", 1],
  ]);
  expect(await counts({ state: "stuck" }, [ticked ?? ""])).toEqual([
    ["Orders app", 1],
  ]);
  expect(await counts({ senderId: randomUUID() })).toEqual([]);
  expect(await counts({}, [])).toEqual([]);
});

test("a Not sent event can be re-sent only while its route is on", async () => {
  const app = apps.add();
  const { accountId, post, onlyDelivery, finished, routeTo } = await sendTo([
    app.url,
  ]);
  await post();
  const { delivery } = await onlyDelivery();
  const { id } = await routeTo(app.url);
  const turn = (isOn: boolean) =>
    prisma.route.update({
      where: { id },
      data: { isOn, turnedOffAt: isOn ? null : new Date() },
    });
  // What turning the route off will do to a Waiting delivery.
  await turn(false);
  await prisma.delivery.update({
    where: { id: delivery.id },
    data: {
      state: "not_sent",
      finishedAt: new Date(),
      nextTryAt: null,
      jobId: null,
    },
  });
  await pool.query("delete from pgboss.job");

  await runWorker();
  expect(await resendable(accountId)).toEqual([]);
  expect(await resend(accountId, [delivery.id])).toBe(0);
  expect((await onlyDelivery()).delivery.state).toBe("not_sent");
  await turn(true);
  expect(await resendable(accountId)).toMatchObject([
    { deliveryIds: [delivery.id] },
  ]);
  expect(await resend(accountId, [delivery.id])).toBe(1);
  await finished();
  expect(app.requests).toHaveLength(1);
  expect((await onlyDelivery()).delivery.state).toBe("delivered");
});
