import type { SenderKind } from "database/client";
import { findEventPanel } from "database/event-panel";
import { pauseApp, resumeApp, updateApp } from "database/controls";
import {
  countEventsByState,
  findEvents,
  findNewerAndOlder,
} from "database/events";
import { countResendable } from "database/resend";
import { openQueue } from "database/open-queue";
import { rules } from "database/rules";
import { afterAll, expect, test } from "vitest";
import { apps, pool, prisma, runWorker, sendTo } from "./event-path.ts";

const boss = openQueue(pool, "pgboss");
afterAll(() => boss.stop());

/** An account whose events go to "Orders app" and "Inventory app". */
async function setUp(kind: SenderKind = "stripe") {
  const [orders, inventory] = [apps.add(), apps.add()];
  const account = await sendTo([orders.url, inventory.url], kind);
  const { accountId } = account;
  const { appId: ordersId } = await account.routeTo(orders.url);
  const { appId: inventoryId } = await account.routeTo(inventory.url);
  await updateApp(prisma, accountId, inventoryId, { name: "Inventory app" });
  return {
    ...account,
    orders,
    inventory,
    ordersId,
    inventoryId,
  };
}

const typesOf = ({ events }: Awaited<ReturnType<typeof findEvents>>) =>
  events.map(({ type }) => type);
const ofType = (type: string) => JSON.stringify({ type });

// Fails one event alone without pausing its route, and quickly.
const QUICK_STUCK = {
  secondsBetweenTries: [0, 0, 0, 0],
  failuresInARowBeforePause: 100,
};

test("the list holds the account's events, newest first, and never another account's", async () => {
  const riya = await setUp();
  const other = await setUp();
  await riya.post(ofType("first"));
  await other.post(ofType("not hers"));
  await riya.post(
    JSON.stringify({
      type: "second",
      data: { object: { receipt_email: "Asha@example.com" } },
    }),
  );
  await runWorker();
  await riya.finished();
  await other.finished();

  const list = await findEvents(prisma, riya.accountId, {}, 50);
  expect(typesOf(list)).toEqual(["second", "first"]);
  expect(list.count).toBe(2);
  expect(list.events[0]).toMatchObject({
    receivedAt: expect.any(Date) as Date,
    sender: { kind: "stripe", name: "Stripe" },
    customerEmail: "asha@example.com",
    deliveries: [
      { state: "delivered", appId: riya.ordersId },
      { state: "delivered", appId: riya.inventoryId },
    ],
  });
});

test("the list says which events are being sent again after a pause", async () => {
  const { accountId, ordersId, post, finished } = await setUp();
  const sendingAgain = async () =>
    (await findEvents(prisma, accountId, {}, 50)).events.map(({ deliveries }) =>
      deliveries.map(({ isSendingAgain }) => isSendingAgain),
    );
  await pauseApp(prisma, boss, accountId, ordersId);
  await post("held");
  expect(await sendingAgain()).toEqual([[false, false]]);
  await resumeApp(prisma, boss, accountId, ordersId);
  await post("new");
  expect(await sendingAgain()).toEqual([
    [false, false],
    [true, false],
  ]);
  await runWorker();
  await finished();
  expect(await sendingAgain()).toEqual([
    [false, false],
    [false, false],
  ]);
});

test("each filter narrows the list, and they combine", async () => {
  const riya = await setUp();
  const other = await setUp();
  const postFromShopify = await riya.addPoster("shopify");
  riya.orders.answer = ({ body }) => ({
    status: body.toString().includes("bad") ? 500 : 200,
  });
  await riya.post(ofType("good"));
  await riya.post(ofType("bad"));
  await postFromShopify("{}", { "X-Shopify-Topic": "good order" });
  await postFromShopify('"bad"', { "X-Shopify-Topic": "bad order" });
  await runWorker(QUICK_STUCK);
  await riya.finished();
  const [shopify] = await prisma.sender.findMany({
    where: { accountId: riya.accountId, kind: "shopify" },
  });

  const { ordersId, inventoryId } = riya;
  const senderId = shopify?.id;
  const find = async (filters: Parameters<typeof findEvents>[2]) =>
    typesOf(await findEvents(prisma, riya.accountId, filters, 50));
  expect(await find({ state: "stuck" })).toEqual(["bad order", "bad"]);
  expect(await find({ senderId })).toEqual(["bad order", "good order"]);
  expect(await find({ appId: ordersId })).toHaveLength(4);
  expect(await find({ appId: other.ordersId })).toEqual([]);
  expect(await find({ state: "stuck", appId: ordersId })).toHaveLength(2);
  // Both events are Stuck, but not on the way to this app.
  expect(await find({ state: "stuck", appId: inventoryId })).toEqual([]);
  expect(await find({ state: "delivered", appId: ordersId })).toEqual([
    "good order",
    "good",
  ]);
  expect(await find({ state: "stuck", appId: ordersId, senderId })).toEqual([
    "bad order",
  ]);
  expect(await find({ state: "waiting" })).toEqual([]);

  const count = (filters: Parameters<typeof findEvents>[2]) =>
    countEventsByState(prisma, riya.accountId, filters);
  // An event that is Stuck at one app and Delivered at the other counts in both.
  const all = { waiting: 0, delivered: 4, stuck: 2, not_sent: 0 };
  expect(await count({})).toEqual(all);
  expect(await count({ state: "stuck" })).toEqual(all);
  expect(await count({ appId: ordersId, senderId })).toEqual({
    waiting: 0,
    delivered: 1,
    stuck: 1,
    not_sent: 0,
  });
});

test("the list says how many events match and loads older ones on request", async () => {
  const { accountId, post } = await setUp();
  for (const type of ["1", "2", "3", "4", "5"]) await post(ofType(type));

  const page = await findEvents(prisma, accountId, {}, 2);
  expect(typesOf(page)).toEqual(["5", "4"]);
  expect(page.count).toBe(5);
  const longer = await findEvents(prisma, accountId, {}, 4);
  expect(typesOf(longer)).toEqual(["5", "4", "3", "2"]);
});

test("however many events are asked for, the list holds no more than its most, and still counts all", async () => {
  const { accountId, post } = await setUp();
  for (const type of ["1", "2", "3"]) await post(ofType(type));

  const { eventsListedAtMost } = rules;
  expect(eventsListedAtMost).toBe(1_000);
  rules.eventsListedAtMost = 2;
  try {
    const page = await findEvents(prisma, accountId, {}, 1_000_000);
    expect(typesOf(page)).toEqual(["3", "2"]);
    expect(page.count).toBe(3);
  } finally {
    rules.eventsListedAtMost = eventsListedAtMost;
  }
});

test("the list goes on with the events older than the last one shown, to the very first", async () => {
  const { accountId, post, finished } = await setUp();
  const other = await setUp();
  for (const type of ["1", "2", "3", "4", "5"]) await post(ofType(type));
  await other.post(ofType("not hers"));
  await runWorker();
  await finished();
  const after = ({ events }: Awaited<ReturnType<typeof findEvents>>) =>
    findEvents(prisma, accountId, { olderThan: events.at(-1) }, 2);

  const first = await findEvents(prisma, accountId, {}, 2);
  expect(first.count).toBe(5);
  const second = await after(first);
  expect(typesOf(second)).toEqual(["3", "2"]);
  expect(second.count).toBe(3);
  const third = await after(second);
  expect(typesOf(third)).toEqual(["1"]);
  expect(third.count).toBe(1);

  // The states above the list, "Re-send all that match" and an event's place are about the same events.
  const filters = { olderThan: first.events.at(-1) };
  expect(await countEventsByState(prisma, accountId, filters)).toMatchObject({
    delivered: 3,
  });
  const { apps: resendable } = await countResendable(prisma, accountId, {
    filters,
  });
  expect(resendable.map((app) => app.count)).toEqual([3, 3]);
  const [newest] = second.events;
  expect(
    await findNewerAndOlder(prisma, accountId, filters, newest?.id ?? ""),
  ).toEqual({ place: 1, newer: null, older: second.events[1]?.id });
});

test("Newer and Older move through the filtered list, and stay inside the account", async () => {
  const riya = await setUp();
  const other = await setUp();
  const postFromShopify = await riya.addPoster("shopify");
  await other.post();
  await riya.post(ofType("1"));
  await postFromShopify();
  await riya.post(ofType("2"));
  await other.post();
  await riya.post(ofType("3"));
  const { events } = await findEvents(prisma, riya.accountId, {}, 50);
  const [third, second, order, first] = events;
  const senderId = first?.sender.id;
  const from = (id = "", filters = {}) =>
    findNewerAndOlder(prisma, riya.accountId, filters, id);

  expect(await from(third?.id)).toEqual({
    place: 1,
    newer: null,
    older: second?.id,
  });
  expect(await from(second?.id)).toEqual({
    place: 2,
    newer: third?.id,
    older: order?.id,
  });
  expect(await from(second?.id, { senderId })).toEqual({
    place: 2,
    newer: third?.id,
    older: first?.id,
  });
  expect(await from(first?.id)).toEqual({
    place: 4,
    newer: order?.id,
    older: null,
  });
  expect(await from(first?.id, { senderId })).toMatchObject({ place: 3 });
  // An event that has left the filtered list, as after a re-send, still leads back into it.
  expect(await from(order?.id, { senderId })).toEqual({
    place: null,
    newer: second?.id,
    older: first?.id,
  });
  const theirs = await findEvents(prisma, other.accountId, {}, 50);
  expect(await from(theirs.events[0]?.id)).toEqual({
    place: null,
    newer: null,
    older: null,
  });
});

// The fields are in docs.stripe.com/api, shopify.dev/docs/api/webhooks and docs.github.com/en/webhooks.
const stripe = (type: string, object: object) => ({
  kind: "stripe" as const,
  body: { type, data: { object } },
});
const order = (topic: string, body: object = { name: "#1042" }) => ({
  kind: "shopify" as const,
  body,
  headers: { "X-Shopify-Topic": topic },
});
const push = (ref: string, body: object = {}) => ({
  kind: "github" as const,
  body: { ref, repository: { default_branch: "main" }, ...body },
  headers: { "X-GitHub-Event": "push" },
});

test.each<{
  kind: SenderKind;
  body: unknown;
  headers?: Record<string, string>;
  title: string | null;
}>([
  {
    ...stripe("payment_intent.succeeded", {
      amount_received: 120000,
      currency: "inr",
    }),
    title: "Payment of ₹1,200 succeeded",
  },
  {
    ...stripe("payment_intent.succeeded", {
      amount_received: 1099,
      currency: "usd",
    }),
    title: "Payment of $10.99 succeeded",
  },
  {
    // The yen has no smaller unit, so dividing by 100 would be wrong.
    ...stripe("payment_intent.succeeded", {
      amount_received: 500,
      currency: "jpy",
    }),
    title: "Payment succeeded",
  },
  {
    ...stripe("checkout.session.completed", {
      amount_total: 435050,
      currency: "inr",
    }),
    title: "Checkout of ₹4,350.50 completed",
  },
  {
    ...stripe("checkout.session.completed", {
      amount_total: null,
      currency: "no such currency",
    }),
    title: "Checkout completed",
  },
  {
    ...stripe("charge.refunded", { amount_refunded: 345000, currency: "inr" }),
    title: "₹3,450 refunded",
  },
  {
    ...stripe("refund.created", { amount: 345000, currency: "inr" }),
    title: "Refund of ₹3,450 created",
  },
  {
    ...stripe("customer.created", { name: "Asha" }),
    title: "customer.created",
  },
  { ...order("orders/create"), title: "Order #1042 created" },
  { ...order("orders/updated"), title: "Order #1042 updated" },
  { ...order("orders/cancelled"), title: "Order #1042 cancelled" },
  { ...order("orders/create", {}), title: "Order created" },
  { ...order("products/update"), title: "products/update" },
  {
    ...push("refs/heads/main", {
      head_commit: { message: "fix refund rounding\n\nIt was off by one." },
    }),
    title: "Code merged into main: 'fix refund rounding'",
  },
  {
    ...push("refs/heads/main", { head_commit: null }),
    title: "Code merged into main",
  },
  {
    ...push("refs/heads/fix/coupon", { head_commit: { message: "typo" } }),
    title: "Code pushed to another branch: fix/coupon",
  },
  {
    ...push("refs/heads/fix/coupon", { deleted: true, head_commit: null }),
    title: "Branch fix/coupon deleted",
  },
  { ...push("refs/tags/v1"), title: "push" },
  { kind: "other", body: { type: "invoice.paid" }, title: null },
])(
  "an event of a $kind sender is named $title",
  async ({ kind, body, headers, title }) => {
    const { accountId, post } = await setUp(kind);
    await post(JSON.stringify(body), headers);
    const { events } = await findEvents(prisma, accountId, {}, 50);
    expect(events[0]?.title).toBe(title);
  },
);

test("events with an odd or a very large body are listed by their type", async () => {
  const { accountId, addPoster } = await setUp();
  const post = await addPoster("shopify");
  const headers = { "X-Shopify-Topic": "orders/create" };
  await post("null", headers);
  await post("[".repeat(5_000) + "]".repeat(5_000), headers);
  await post(JSON.stringify({ name: "#7", note: "x".repeat(50_000) }), headers);
  await post("not JSON", headers);
  await post(new Uint8Array([0xff, 0x00]), headers);
  const { events } = await findEvents(prisma, accountId, {}, 50);
  expect(events.map(({ title }) => title)).toEqual([
    null,
    null,
    "orders/create",
    "Order created",
    "Order created",
  ]);
});

test.each<{ kind: SenderKind; body: object; customer: string }>([
  {
    kind: "stripe",
    body: { data: { object: { receipt_email: "asha@example.com" } } },
    customer: "asha@example.com",
  },
  { kind: "stripe", body: {}, customer: "no email in this event" },
  { kind: "shopify", body: {}, customer: "no email in this event" },
  {
    kind: "github",
    body: { ref: "refs/heads/main", repository: { full_name: "riya/shop" } },
    customer: "riya/shop",
  },
  {
    kind: "github",
    body: { sender: { email: "dev@example.com" } },
    customer: "not about a customer",
  },
  // The list does not read a body this large, and the panel must not say something else.
  {
    kind: "github",
    body: {
      repository: { full_name: "riya/shop" },
      ref: "refs/heads/main",
      diff: "x".repeat(20_000),
    },
    customer: "not about a customer",
  },
  // We read no email from this kind, so we cannot say that there is none.
  {
    kind: "other",
    body: { email: "asha@example.com" },
    customer: "customer not known",
  },
])(
  "the list and the panel give an event of $kind the same name, and say whose it is: $customer",
  async ({ kind, body, customer }) => {
    const { accountId, post } = await sendTo([], kind);
    await post(JSON.stringify(body), { "X-GitHub-Event": "push" });
    const { events } = await findEvents(prisma, accountId, {}, 50);
    expect(events).toMatchObject([{ customer }]);
    const { id = "", title } = events[0] ?? {};
    expect(
      await findEventPanel(prisma, accountId, id, "Asia/Kolkata"),
    ).toMatchObject({ customer, title });
  },
);
