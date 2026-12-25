import { randomUUID } from "node:crypto";
import {
  addApp,
  addSender,
  addTestApp,
  createAccount,
  findSendersAndApps,
  receivingUrl,
  setUpTest,
} from "database/account";
import { findApp } from "database/app";
import type { SampleEvent } from "database/client";
import { turnRouteOff } from "database/controls";
import { countEventsByState, findEvents } from "database/events";
import { findEvent } from "database/event";
import { textOf } from "database/event-text";
import { at, readJson } from "database/json";
import { openQueue } from "database/open-queue";
import { countResendable } from "database/resend";
import { rules } from "database/rules";
import { sampleEvents } from "database/sample-events";
import { listReceipts } from "database/test-app";
import {
  findAppsReached,
  findTestBatch,
  sendSamples,
} from "database/test-batch";
import { serve } from "receiver/serve";
import { createTestApp } from "test-app/answer";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  apps,
  databaseUrl,
  pool,
  prisma,
  receiver,
  runWorker,
  served,
  until,
} from "./event-path.ts";

const testApp = createTestApp(databaseUrl);
let hosted: Awaited<ReturnType<typeof serve>>;

beforeAll(async () => {
  hosted = await serve(async (request) => {
    const { url, method, headers } = request;
    const body = Buffer.from(await request.clone().arrayBuffer());
    (apps.byUrl(url) ?? apps.addHosted(url)).requests.push({
      eventId: String(headers.get("Catchup-Event-Id")),
      method,
      headers: Object.fromEntries(headers),
      body,
      at: Date.now(),
    });
    return testApp.fetch(request);
  });
});

afterAll(async () => {
  await hosted.close();
  await testApp.close();
});

async function openAccount() {
  const { id: accountId } = await createAccount(prisma, {
    clerkUserId: `user_${randomUUID()}`,
    email: "riya@shop.in",
    hasRealInbox: true,
  });
  return accountId;
}

/** An account on which "Set up a test" was pressed, with what the Send button and the Events page do there. */
async function setUp() {
  const accountId = await openAccount();
  await setUpTest(prisma, accountId, hosted.url);
  const { senders, apps: testApps } = await findSendersAndApps(
    prisma,
    accountId,
  );
  return {
    accountId,
    senders,
    testApps,
    press: async (
      sample: SampleEvent,
      count: 1 | 10 | 100 = 1,
      url = served.url,
      by = accountId,
    ) => {
      const { kind } = sampleEvents[sample];
      const senderId = senders.find((sender) => sender.kind === kind)?.id ?? "";
      const batch = await sendSamples(prisma, url, by, {
        batchId: randomUUID(),
        senderId,
        sample,
        count,
        appIds: (await findAppsReached(prisma, accountId)).flatMap((app) =>
          app.senderId === senderId ? [app.id] : [],
        ),
      });
      if (!batch) throw new Error("The apps have changed");
      return batch;
    },
    find: (testBatchId?: string) =>
      findEvents(prisma, accountId, { testBatchId }, 200),
    delivered: (timeout?: number) =>
      until(async () => {
        const count = await countEventsByState(prisma, accountId, {});
        return count.waiting === 0;
      }, timeout),
  };
}

const FULL_SET = {
  senders: [
    { kind: "stripe", name: "Stripe" },
    { kind: "shopify", name: "Shopify" },
    { kind: "github", name: "GitHub" },
  ],
  apps: [
    { kind: "test_app", name: "Test app 1", testAppSwitch: "working" },
    { kind: "test_app", name: "Test app 2", testAppSwitch: "working" },
  ],
};

test('"Set up a test" adds three senders and two test apps with every route on', async () => {
  const accountId = await openAccount();
  await setUpTest(prisma, accountId, hosted.url);

  const added = await findSendersAndApps(prisma, accountId);
  expect(added).toMatchObject(FULL_SET);
  for (const { id } of added.apps)
    expect((await findApp(prisma, accountId, id))?.routes).toMatchObject(
      FULL_SET.senders.map((sender) => ({ isOn: true, sender })),
    );
});

test('"Set up a test" pressed twice at once, and once more, makes one set', async () => {
  const accountId = await openAccount();
  await Promise.all([
    setUpTest(prisma, accountId, hosted.url),
    setUpTest(prisma, accountId, hosted.url),
  ]);
  await setUpTest(prisma, accountId, hosted.url);

  expect(await findSendersAndApps(prisma, accountId)).toMatchObject(FULL_SET);
});

test('"Set up a test" ticks every sender for each app that was there', async () => {
  const accountId = await openAccount();
  const own = await addApp(prisma, {
    accountId,
    name: "Orders app",
    url: "https://orders.shop.in",
  });
  const old = await addTestApp(prisma, { accountId, name: "Mine" }, hosted.url);
  await setUpTest(prisma, accountId, hosted.url);

  for (const { id } of [own, old])
    expect((await findApp(prisma, accountId, id))?.routes).toMatchObject(
      FULL_SET.senders.map((sender) => ({ isOn: true, sender })),
    );
});

test('"Set up a test" ticks a sender of the kind Other for both new test apps', async () => {
  const accountId = await openAccount();
  await addSender(prisma, { accountId, kind: "other", name: "Loyalty points" });
  await setUpTest(prisma, accountId, hosted.url);

  const added = await findSendersAndApps(prisma, accountId);
  expect(added.apps).toHaveLength(2);
  for (const { id } of added.apps)
    expect((await findApp(prisma, accountId, id))?.routes).toMatchObject(
      [{ kind: "other", name: "Loyalty points" }, ...FULL_SET.senders].map(
        (sender) => ({ isOn: true, sender }),
      ),
    );
});

test("Send sends one Stripe payment to the receiving URL, and both test apps receive it", async () => {
  const { accountId, testApps, press, find, delivered } = await setUp();
  await runWorker();
  const batch = await press("payment_succeeded");
  expect(batch).toMatchObject({ askedFor: 1, accepted: 1, refused: 0 });
  await delivered();

  const { count, events } = await find(batch.id);
  expect(count).toBe(1);
  expect(events[0]).toMatchObject({
    type: "payment_intent.succeeded",
    title: "Payment of ₹1,499 succeeded",
    customerEmail: "asha.verma@example.com",
    deliveries: [{ state: "delivered" }, { state: "delivered" }],
  });
  const event = await findEvent(prisma, accountId, events[0]?.id ?? "");
  expect(event?.senderEventId).toMatch(/^evt_\w+$/);
  for (const { id } of testApps)
    expect(await listReceipts(prisma, accountId, id, 200)).toMatchObject({
      total: 1,
      newest: [{ eventId: event?.senderEventId, timesReceived: 1 }],
    });
});

const EVT = /^evt_[A-Za-z0-9]{24}$/;
const UUID = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/;

// Where each sender puts the customer and the order: issue #7.
test.each<{
  sample: SampleEvent;
  type: string;
  title: string;
  id: RegExp;
  found: Record<string, unknown>;
}>([
  {
    sample: "payment_succeeded",
    type: "payment_intent.succeeded",
    title: "Payment of ₹1,499 succeeded",
    id: EVT,
    found: {
      "data.object.receipt_email": "asha.verma@example.com",
      "data.object.metadata.order_id": "1042",
    },
  },
  {
    sample: "checkout_completed",
    type: "checkout.session.completed",
    title: "Checkout of ₹1,499 completed",
    id: EVT,
    found: {
      "data.object.customer_details.email": "asha.verma@example.com",
      "data.object.metadata.order_id": "1042",
    },
  },
  {
    sample: "refund_created",
    type: "charge.refunded",
    title: "₹1,499 refunded",
    id: EVT,
    found: {
      "data.object.billing_details.email": "asha.verma@example.com",
      "data.object.metadata.order_id": "1042",
    },
  },
  {
    sample: "order_created",
    type: "orders/create",
    title: "Order #1042 created",
    id: UUID,
    found: {
      email: "asha.verma@example.com",
      "customer.email": "asha.verma@example.com",
      name: "#1042",
      order_number: 1042,
      cancelled_at: null,
    },
  },
  {
    sample: "order_updated",
    type: "orders/updated",
    title: "Order #1042 updated",
    id: UUID,
    found: {
      email: "asha.verma@example.com",
      name: "#1042",
      order_number: 1042,
      cancelled_at: null,
    },
  },
  {
    sample: "order_cancelled",
    type: "orders/cancelled",
    title: "Order #1042 cancelled",
    id: UUID,
    found: {
      email: "asha.verma@example.com",
      name: "#1042",
      order_number: 1042,
      cancel_reason: "customer",
    },
  },
  {
    sample: "code_merged",
    type: "push",
    title: "Code merged into main: 'fix refund rounding'",
    id: UUID,
    found: {
      ref: "refs/heads/main",
      "repository.default_branch": "main",
      "repository.full_name": "catchup-sample-shop/orders-app",
      "pusher.name": "arjun-dev",
    },
  },
  {
    sample: "code_pushed",
    type: "push",
    title: "Code pushed to refund-rounding: 'fix refund rounding'",
    id: UUID,
    found: {
      ref: "refs/heads/refund-rounding",
      "repository.default_branch": "main",
      "repository.full_name": "catchup-sample-shop/orders-app",
      "pusher.name": "arjun-dev",
    },
  },
])(
  "the sample $sample is read as $type, with its customer and order where that sender puts them",
  async ({ sample, type, title, id, found }) => {
    const { accountId, press, find } = await setUp();
    const batch = await press(sample);
    expect(batch).toMatchObject({ accepted: 1, refused: 0 });

    const { events } = await find(batch.id);
    const [listed] = events;
    expect(listed).toMatchObject({
      type,
      title,
      customerEmail: type === "push" ? null : "asha.verma@example.com",
    });
    const event = await findEvent(prisma, accountId, listed?.id ?? "");
    expect(event?.senderEventId).toMatch(id);
    const body = readJson(event && textOf(event));
    for (const [path, value] of Object.entries(found))
      expect(at(body, path), path).toBe(value);
  },
);

test("100 are sent within 10 seconds, all accepted, and the Events page shows exactly those", async () => {
  const { accountId, press, find, delivered } = await setUp();
  await runWorker();
  await press("order_created");
  const startedAt = performance.now();
  const batch = await press("order_created", 100);
  const took = performance.now() - startedAt;

  expect(took).toBeLessThan(10_000);
  expect(batch).toMatchObject({
    sample: "order_created",
    askedFor: 100,
    accepted: 100,
    refused: 0,
    sentAt: expect.any(Date) as Date,
  });
  expect(batch.tookMs).toBeGreaterThan(0);
  expect(batch.tookMs).toBeLessThanOrEqual(Math.ceil(took));

  await delivered(40_000);
  const { count, events } = await find(batch.id);
  expect(count).toBe(100);
  // The customers are taken in turn, and the press before took the first order.
  expect(new Set(events.map((event) => event.customerEmail)).size).toBe(20);
  expect(new Set(events.map((event) => event.title)).size).toBe(100);
  expect(events.map((event) => event.title)).not.toContain(
    "Order #1042 created",
  );
  for (const { deliveries } of events)
    expect(deliveries).toMatchObject([
      { state: "delivered" },
      { state: "delivered" },
    ]);
  expect((await find()).count).toBe(101);
  expect(
    await countEventsByState(prisma, accountId, { testBatchId: batch.id }),
  ).toMatchObject({ delivered: 100 });
  // "Re-send all that match" on that page is about the same events.
  const { apps: resendable } = await countResendable(prisma, accountId, {
    filters: { testBatchId: batch.id },
  });
  expect(resendable.map((app) => app.count)).toEqual([100, 100]);
  // A test app acts once on each ID, so 101 receipts are 101 different IDs.
  for (const app of apps.all()) expect(app.requests).toHaveLength(101);
  const { apps: testApps } = await findSendersAndApps(prisma, accountId);
  for (const { id } of testApps)
    expect((await listReceipts(prisma, accountId, id, 200)).total).toBe(101);
}, 60_000);

test("a second press of a GitHub sample is about the other repository", async () => {
  const { press, find } = await setUp();
  const titles = [];
  for (const batch of [await press("code_merged"), await press("code_merged")])
    titles.push((await find(batch.id)).events[0]?.title);
  expect(titles).toEqual([
    "Code merged into main: 'fix refund rounding'",
    "Code merged into main: 'count returned items as stock'",
  ]);
});

test("a send is counted from the answers: some refused, all refused, or no receiver there", async () => {
  const { press, find } = await setUp();
  let asked = 0;
  const flaky = await serve(async (request) => {
    asked += 1;
    if (asked % 5 === 0) return new Response("Busy", { status: 503 });
    return receiver.fetch(request);
  });
  const some = await press("payment_succeeded", 10, flaky.url);
  expect(some).toMatchObject({ askedFor: 10, accepted: 8, refused: 2 });
  expect((await find(some.id)).count).toBe(8);

  // A sender does not follow a redirect either.
  const moved = await serve(({ url }) => {
    const Location = new URL(new URL(url).pathname, served.url).href;
    return Promise.resolve(
      new Response(null, { status: 307, headers: { Location } }),
    );
  });
  expect(await press("payment_succeeded", 1, moved.url)).toMatchObject({
    accepted: 0,
    refused: 1,
  });

  await flaky.close();
  await moved.close();
  const none = await press("payment_succeeded", 100, flaky.url);
  expect(none).toMatchObject({ askedFor: 100, accepted: 0, refused: 100 });
  expect((await find(none.id)).count).toBe(0);
  expect((await find()).count).toBe(8);
});

test("a send of 100 is over within 10 seconds when the receiver never answers, or answers only half", async () => {
  const [none, half] = [await setUp(), await setUp()];
  const over = new AbortController();
  const hang = () =>
    new Promise<Response>((resolve) => {
      over.signal.addEventListener("abort", () => {
        resolve(new Response(null, { status: 503 }));
      });
    });
  const asked = { none: 0, half: 0 };
  const silent = await serve(() => {
    asked.none += 1;
    return hang();
  });
  const halfSilent = await serve((request) => {
    asked.half += 1;
    return asked.half <= 50 ? hang() : receiver.fetch(request);
  });

  const startedAt = performance.now();
  const batches = await Promise.all([
    none.press("payment_succeeded", 100, silent.url),
    half.press("payment_succeeded", 100, halfSilent.url),
  ]);
  const took = performance.now() - startedAt;
  over.abort();
  await silent.close();
  await halfSilent.close();

  expect(took).toBeLessThan(10_000);
  expect(asked).toEqual({ none: 100, half: 100 });
  expect(batches).toMatchObject([
    { askedFor: 100, accepted: 0, refused: 100 },
    { askedFor: 100, accepted: 50, refused: 50 },
  ]);
}, 60_000);

test("an event that is saved although its answer was a refusal is among the events of the send", async () => {
  const { accountId, press, find } = await setUp();
  let asked = 0;
  const late = await serve(async (request) => {
    asked += 1;
    const isLast = asked === 10;
    const reply = await receiver.fetch(request);
    return isLast ? new Response("Send it again", { status: 503 }) : reply;
  });
  const batch = await press("payment_succeeded", 10, late.url);
  await late.close();

  expect(batch).toMatchObject({ accepted: 9, refused: 1 });
  expect((await find(batch.id)).count).toBe(10);
  expect(await findTestBatch(prisma, accountId)).toMatchObject({
    accepted: 9,
    refused: 1,
    saved: 10,
  });
});

test("two presses at once send different orders", async () => {
  const { press, find } = await setUp();
  await Promise.all([press("order_created", 10), press("order_created", 10)]);
  const { events } = await find();
  expect(new Set(events.map(({ title }) => title)).size).toBe(20);
});

test("the apps named beside Send are exactly the ones that the samples reach", async () => {
  const { accountId, senders, press, find, delivered } = await setUp();
  const [stripe, shopify] = senders;
  if (!stripe || !shopify) throw new Error("There are no senders");
  const add = (name: string, unticked: string[], by = accountId) =>
    addApp(prisma, { accountId: by, name, url: apps.add().url }, unticked);
  const orders = await add("Orders app", [shopify.id]);
  const old = await add("Old shop", []);
  const queue = openQueue(pool, "pgboss");
  await turnRouteOff(prisma, queue, accountId, old.id, stripe.id);
  await queue.stop();
  const other = await setUp();
  const theirs = await add("Not hers", [], other.accountId);

  const reached = await findAppsReached(prisma, accountId);
  const namesFor = (id: string) =>
    reached.flatMap(({ senderId, name }) => (senderId === id ? [name] : []));
  expect(namesFor(stripe.id)).toEqual([
    "Test app 1",
    "Test app 2",
    "Orders app",
  ]);
  expect(namesFor(shopify.id)).toEqual([
    "Test app 1",
    "Test app 2",
    "Old shop",
  ]);
  expect(reached.map(({ name, kind }) => `${name}: ${kind}`)).toEqual(
    expect.arrayContaining(["Orders app: own_url", "Test app 1: test_app"]),
  );

  await runWorker();
  const nameOf = new Map(
    (await findSendersAndApps(prisma, accountId)).apps.map((app) => [
      app.id,
      app.name,
    ]),
  );
  for (const [sample, sender] of [
    ["payment_succeeded", stripe],
    ["order_created", shopify],
  ] as const) {
    const batch = await press(sample);
    const { events } = await find(batch.id);
    expect(
      events[0]?.deliveries.map(({ appId }) => nameOf.get(appId)).toSorted(),
    ).toEqual(namesFor(sender.id).toSorted());
  }
  await delivered();
  expect(apps.byUrl(orders.url)?.requests).toHaveLength(1);
  expect(apps.byUrl(old.url)?.requests).toHaveLength(1);
  expect(apps.byUrl(theirs.url)?.requests).toHaveLength(0);
});

test("nothing is sent when the events go to an own app that the page did not name", async () => {
  const { accountId, senders, find } = await setUp();
  const senderId = senders[0]?.id ?? "";
  const pressWith = (appIds: string[]) =>
    sendSamples(prisma, served.url, accountId, {
      batchId: randomUUID(),
      senderId,
      sample: "payment_succeeded",
      count: 1,
      appIds,
    });
  const findIds = async () =>
    (await findAppsReached(prisma, accountId)).flatMap((app) =>
      app.senderId === senderId ? [app.id] : [],
    );

  const named = await findIds();
  const url = apps.add().url;
  const orders = await addApp(prisma, { accountId, name: "Orders app", url });
  expect(await pressWith(named)).toBeNull();
  const [first = "", second = ""] = named;
  expect(await pressWith([first, second, randomUUID()])).toBeNull();
  expect((await find()).count).toBe(0);
  expect(await findTestBatch(prisma, accountId)).toBeNull();

  expect(await pressWith(await findIds())).toMatchObject({ accepted: 1 });

  // The question before Send is about her own apps, so no other difference stops the press.
  const withOrders = await findIds();
  await addTestApp(prisma, { accountId, name: "Mine" }, hosted.url);
  expect(await pressWith(withOrders)).toMatchObject({ accepted: 1 });
  const queue = openQueue(pool, "pgboss");
  await turnRouteOff(prisma, queue, accountId, orders.id, senderId);
  await queue.stop();
  expect(await pressWith(withOrders)).toMatchObject({ accepted: 1 });
  const { events } = await find();
  expect(events.map(({ deliveries }) => deliveries.length)).toEqual([3, 4, 3]);
});

test("nobody can send to a sender of another account", async () => {
  const riya = await setUp();
  const other = await setUp();
  await expect(
    riya.press("payment_succeeded", 1, served.url, other.accountId),
  ).rejects.toThrow();
  expect((await riya.find()).count).toBe(0);
});

test("the batch of an event is kept only when it is one of the account's own", async () => {
  const riya = await setUp();
  const other = await setUp();
  const theirs = await other.press("payment_succeeded");
  const hers = await riya.press("payment_succeeded");
  const { senders } = await findSendersAndApps(prisma, riya.accountId);
  const [sender] = senders;
  if (!sender) throw new Error("There is no sender");
  const url = receivingUrl(served.url, sender);
  const names = [theirs.id, hers.id, randomUUID(), "not an ID", "", null];
  for (const name of names) {
    const reply = await fetch(url, {
      method: "POST",
      body: JSON.stringify({ name }),
      headers: name === null ? {} : { "Catchup-Test-Batch": name },
    });
    expect(reply.status).toBe(200);
  }

  expect((await riya.find()).count).toBe(1 + names.length);
  expect((await riya.find(hers.id)).count).toBe(2);
  expect((await riya.find(theirs.id)).count).toBe(0);
  expect((await other.find(theirs.id)).count).toBe(1);
});

test("the app gets the sample's headers and never the name of the batch", async () => {
  const { accountId, press, find, delivered } = await setUp();
  await runWorker();
  const batch = await press("order_created");
  await delivered();

  const requests = apps.all().flatMap((app) => app.requests);
  expect(requests).toHaveLength(2);
  for (const { headers } of requests) {
    expect(headers).toMatchObject({
      "content-type": "application/json",
      "x-shopify-topic": "orders/create",
    });
    expect(JSON.stringify(headers)).not.toContain(batch.id);
    expect(Object.keys(headers)).not.toContain("catchup-test-batch");
  }
  const { events } = await find(batch.id);
  const event = await findEvent(prisma, accountId, events[0]?.id ?? "");
  // The event keeps its headers as they arrived.
  expect(event?.headers).toContainEqual(["catchup-test-batch", batch.id]);
});

test("the result of the last send can be read again, and so can that of an earlier one", async () => {
  const { accountId, press } = await setUp();
  const other = await setUp();
  expect(await findTestBatch(prisma, accountId)).toBeNull();

  const first = await press("payment_succeeded");
  const last = await press("order_created", 10);
  const theirs = await other.press("code_merged");
  expect(await findTestBatch(prisma, accountId)).toEqual({
    ...last,
    saved: 10,
    unfinished: null,
  });
  expect(last).toMatchObject({
    askedFor: 10,
    accepted: 10,
    refused: 0,
    sample: "order_created",
    sender: { name: "Shopify" },
  });
  expect(await findTestBatch(prisma, accountId, first.id)).toMatchObject(first);
  expect(await findTestBatch(prisma, accountId, theirs.id)).toBeNull();
});

test("a send that is still on its way says how far it got, and one that takes too long that it stopped", async () => {
  const { accountId, press } = await setUp();
  let asked = 0;
  let letGo = () => {};
  const isLetGo = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  const slow = await serve(async (request) => {
    asked += 1;
    if (asked > 4) await isLetGo;
    return receiver.fetch(request);
  });
  const pressed = press("payment_succeeded", 10, slow.url);
  const { testSendStoppedAfterSeconds } = rules;
  try {
    await until(async () => {
      const batch = await findTestBatch(prisma, accountId);
      return batch?.saved === 4;
    });
    expect(await findTestBatch(prisma, accountId)).toMatchObject({
      askedFor: 10,
      accepted: null,
      saved: 4,
      unfinished: { isStopped: false },
    });
    rules.testSendStoppedAfterSeconds = 0;
    expect(await findTestBatch(prisma, accountId)).toMatchObject({
      saved: 4,
      unfinished: { isStopped: true },
    });
  } finally {
    rules.testSendStoppedAfterSeconds = testSendStoppedAfterSeconds;
    letGo();
  }
  const batch = await pressed;
  await slow.close();
  expect(batch).toMatchObject({ accepted: 10, refused: 0 });
  expect(await findTestBatch(prisma, accountId)).toEqual({
    ...batch,
    saved: 10,
    unfinished: null,
  });
});
