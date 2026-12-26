import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  addApp,
  addSender,
  addTestApp,
  createAccount,
  findSendersAndApps,
} from "database/account";
import { findApp } from "database/app";
import { createPrisma, type SenderKind } from "database/client";
import { tryAppNow, updateApp } from "database/controls";
import { findEvent } from "database/event";
import { findHome } from "database/home";
import { openQueue } from "database/open-queue";
import { rules } from "database/rules";
import {
  listReceipts,
  setTestAppSwitch,
  setTestAppWait,
} from "database/test-app";
import pg from "pg";
import { createReceiver } from "receiver/receive";
import { serve } from "receiver/serve";
import { createTestApp } from "test-app/answer";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { checkNothingDisagrees } from "./check-nothing-disagrees.ts";
import { createOwnDatabase } from "./own-database.ts";
import { startWorker } from "./start-worker.ts";

const databaseUrl = await createOwnDatabase();
const pool = new pg.Pool({ connectionString: databaseUrl });
const prisma = createPrisma(pool);
const receiver = createReceiver(databaseUrl);
const testApp = createTestApp(databaseUrl);
// As the dashboard has it.
const queue = openQueue(pool, "pgboss");
const normalRules = { ...rules };
// Every request the test-app program got, by the URL of the test app.
const asked = new Map<
  string,
  { url: string; requests: { eventId: string; at: number }[] }
>();
let served: Awaited<ReturnType<typeof serve>>;
let hosted: Awaited<ReturnType<typeof serve>>;
let worker: Awaited<ReturnType<typeof startWorker>> | undefined;

beforeAll(async () => {
  served = await serve(receiver.fetch);
  hosted = await serve((request) => {
    const { url, headers } = request;
    const app = asked.get(url) ?? { url, requests: [] };
    app.requests.push({
      eventId: String(headers.get("Catchup-Event-Id")),
      at: Date.now(),
    });
    asked.set(url, app);
    return testApp.fetch(request);
  });
});

afterEach(async () => {
  await worker?.stop();
  worker = undefined;
  Object.assign(rules, normalRules);
  try {
    await checkNothingDisagrees(prisma, pool, {
      all: () => [...asked.values()],
      byUrl: (url) => asked.get(url),
    });
  } finally {
    asked.clear();
    await pool.query('truncate "Account" cascade; delete from pgboss.job');
  }
});

afterAll(async () => {
  await served.close();
  await hosted.close();
  await receiver.close();
  await testApp.close();
  await queue.stop();
  await prisma.$disconnect();
  await pool.end();
});

/** An account with one sender whose events go to the given number of test apps. */
async function setUp({
  kind = "stripe",
  testApps = 1,
}: { kind?: SenderKind; testApps?: number } = {}) {
  const account = await createAccount(prisma, {
    clerkUserId: `user_${randomUUID()}`,
    email: "riya@shop.in",
    hasRealInbox: true,
  });
  const sender = await addSender(prisma, {
    accountId: account.id,
    kind,
    name: "A sender",
  });
  const added = [];
  for (let number = 1; number <= testApps; number += 1)
    added.push(
      await addTestApp(
        prisma,
        { accountId: account.id, name: `Test app ${String(number)}` },
        hosted.url,
      ),
    );
  const [app] = added;
  if (!app) throw new Error("There is no test app");

  return {
    account,
    sender,
    app,
    apps: added,
    post: async (body = '{"id":"evt_1"}', headers = {}) => {
      const reply = await fetch(`${served.url}/${kind}/${sender.token}`, {
        method: "POST",
        body,
        headers,
      });
      expect(reply.status).toBe(200);
    },
    receipts: (appId = app.id, limit = 100) =>
      listReceipts(prisma, account.id, appId, limit),
    /** Every delivery to one test app, the oldest event first. */
    deliveries: async (appId = app.id) => {
      const saved = await prisma.event.findMany({
        where: { accountId: account.id },
        orderBy: { id: "asc" },
        select: { id: true },
      });
      const events = await Promise.all(
        saved.map(({ id }) => findEvent(prisma, account.id, id)),
      );
      return events.flatMap((event) =>
        (event?.deliveries ?? [])
          .filter((delivery) => delivery.appId === appId)
          .map((delivery) => ({ ...delivery, event })),
      );
    },
  };
}

async function runWorker(changedRules: Partial<typeof rules> = {}) {
  worker = await startWorker(databaseUrl, changedRules);
}

const until = (isTrue: () => boolean | Promise<boolean>, timeout = 12_000) =>
  expect.poll(isTrue, { timeout, interval: 50 }).toBe(true);

test("a new test app has its own address, starts on Working and gets the events of every sender", async () => {
  const { account, sender, app, post, receipts, deliveries } = await setUp();
  expect(new URL(app.url).origin).toBe(hosted.url);
  expect(new URL(app.url).pathname).toMatch(/^\/[A-Za-z0-9]{24}$/);
  expect(app).toMatchObject({
    accountId: account.id,
    name: "Test app 1",
    kind: "test_app",
    testAppSwitch: "working",
    minutesBeforeFailingMessage: 1,
  });
  expect(
    await prisma.route.findMany({ where: { appId: app.id } }),
  ).toMatchObject([{ senderId: sender.id, isOn: true }]);

  await runWorker();
  await post();
  await until(async () => (await deliveries())[0]?.state === "delivered");

  expect((await deliveries())[0]?.tries).toMatchObject([
    { outcome: "success", replyCode: 200, replyText: "OK" },
  ]);
  expect(await receipts()).toMatchObject({
    total: 1,
    newest: [{ eventId: "evt_1", timesReceived: 1 }],
  });
});

test("the list of apps tells a test app from an app with its own URL, and shows its switch", async () => {
  const { account, app } = await setUp();
  const orders = await addApp(prisma, {
    accountId: account.id,
    name: "Orders app",
    url: "https://orders.shop.in",
  });
  await setTestAppSwitch(prisma, account.id, app.id, "too_slow");

  const { apps } = await findSendersAndApps(prisma, account.id);
  expect(apps).toMatchObject([
    {
      id: app.id,
      kind: "test_app",
      testAppSwitch: "too_slow",
      minutesBeforeFailingMessage: 1,
    },
    {
      id: orders.id,
      kind: "own_url",
      testAppSwitch: null,
      minutesBeforeFailingMessage: 30,
    },
  ]);
});

test("a test app gets no events of a sender that was unticked", async () => {
  const { account, sender, post, receipts, deliveries } = await setUp();
  const unticked = await addTestApp(
    prisma,
    { accountId: account.id, name: "Test app 2" },
    hosted.url,
    [sender.id],
  );
  await runWorker();
  await post();
  await until(async () => (await deliveries())[0]?.state === "delivered");

  expect(await deliveries(unticked.id)).toEqual([]);
  expect((await receipts(unticked.id)).total).toBe(0);
});

test("a renamed test app keeps its address", async () => {
  const { account, app } = await setUp();
  await updateApp(prisma, account.id, app.id, { name: "Orders, pretend" });

  const { apps } = await findSendersAndApps(prisma, account.id);
  expect(apps).toMatchObject([{ name: "Orders, pretend", url: app.url }]);
});

test("on Slow the event is still Delivered, after about 5 seconds", async () => {
  const { account, app, post, receipts, deliveries } = await setUp();
  await setTestAppSwitch(prisma, account.id, app.id, "slow");
  await runWorker();
  await post();
  await until(async () => (await deliveries())[0]?.state === "delivered");

  const [delivery] = await deliveries();
  expect(delivery?.tries).toMatchObject([
    { outcome: "success", replyCode: 200, replyText: "OK" },
  ]);
  const [only] = delivery?.tries ?? [];
  const took =
    (only?.finishedAt?.getTime() ?? Infinity) -
    (only?.startedAt.getTime() ?? 0);
  expect(took).toBeGreaterThan(4_900);
  expect(took).toBeLessThan(7_000);
  expect((await receipts()).newest).toMatchObject([{ timesReceived: 1 }]);
});

test("on Too slow the event is written down while the request is open, sent again, and acted on once", async () => {
  rules.testAppTooSlowSeconds = 3;
  const { account, app, post, receipts, deliveries } = await setUp();
  await setTestAppSwitch(prisma, account.id, app.id, "too_slow");
  await runWorker({
    replyWaitSeconds: 2,
    secondsBetweenTries: [1, 600, 600, 600],
  });
  await post();
  await until(async () => (await receipts()).total === 1);
  expect((await deliveries())[0]?.tries).toMatchObject([{ outcome: null }]);

  await until(
    async () => (await deliveries())[0]?.tries[1]?.outcome === "failure",
  );
  expect((await deliveries())[0]).toMatchObject({
    state: "waiting",
    tries: [
      { replyCode: null, reason: "no answer within 2 seconds" },
      { replyCode: null, reason: "no answer within 2 seconds" },
    ],
  });
  const { total, newest } = await receipts();
  expect(total).toBe(1);
  expect(newest).toMatchObject([{ eventId: "evt_1", timesReceived: 2 }]);
  expect(newest[0]?.lastAt.getTime()).toBeGreaterThan(
    newest[0]?.firstAt.getTime() ?? Infinity,
  );
});

test("on Failing a try fails, and the next request after the switch is back on Working gets through", async () => {
  const { account, app, post, receipts, deliveries } = await setUp();
  await setTestAppSwitch(prisma, account.id, app.id, "failing");
  await runWorker({ secondsBetweenTries: [2, 600, 600, 600] });
  await post();
  await until(
    async () => (await deliveries())[0]?.tries[0]?.outcome === "failure",
  );
  await setTestAppSwitch(prisma, account.id, app.id, "working");
  await until(async () => (await deliveries())[0]?.state === "delivered");

  expect((await deliveries())[0]?.tries).toMatchObject([
    {
      replyCode: 500,
      reason: null,
      replyText: "This test app is switched to Failing.",
    },
    { outcome: "success", replyCode: 200 },
  ]);
  expect((await receipts()).newest).toMatchObject([
    { eventId: "evt_1", timesReceived: 2 },
  ]);
});

test("two test apps have separate switches, and the failing one does not delay the working one", async () => {
  const { account, apps, post, receipts, deliveries } = await setUp({
    testApps: 2,
  });
  const [working, failing] = apps.map(({ id }) => id);
  await setTestAppSwitch(prisma, account.id, failing ?? "", "failing");
  await runWorker({ secondsBetweenTries: [600, 600, 600, 600] });
  await post();
  await until(
    async () =>
      (await deliveries(working))[0]?.state === "delivered" &&
      (await deliveries(failing))[0]?.tries[0]?.outcome === "failure",
  );

  const [delivery] = await deliveries(working);
  const waited =
    (delivery?.finishedAt?.getTime() ?? Infinity) -
    (delivery?.event?.receivedAt.getTime() ?? 0);
  expect(waited).toBeLessThan(1_000);
  expect((await deliveries(failing))[0]?.state).toBe("waiting");
  for (const id of [working, failing])
    expect((await receipts(id)).newest).toMatchObject([{ timesReceived: 1 }]);
});

const shopify = (id: string) => ({ "X-Shopify-Webhook-Id": id });
const github = (id: string) => ({ "X-GitHub-Delivery": id });

test.each<{
  kind: SenderKind;
  first: [body: string, headers?: Record<string, string>];
  another: [body: string, headers?: Record<string, string>];
  ids: [string, string];
}>([
  {
    kind: "stripe",
    first: ['{"id":"evt_8f2k","type":"charge.refunded"}'],
    another: ['{"id":"evt_9a1b","type":"charge.refunded"}'],
    ids: ["evt_8f2k", "evt_9a1b"],
  },
  {
    // The `id` in the body is the order's, and two events can be about one order.
    kind: "shopify",
    first: ['{"id":820982911946154508}', shopify("b54557e4-bdd9")],
    another: ['{"id":820982911946154508}', shopify("c0ffee00-bdd9")],
    ids: ["b54557e4-bdd9", "c0ffee00-bdd9"],
  },
  {
    kind: "github",
    first: ['{"ref":"refs/heads/main"}', github("72d3162e-cc78")],
    another: ['{"ref":"refs/heads/main"}', github("83e4273f-cc78")],
    ids: ["72d3162e-cc78", "83e4273f-cc78"],
  },
])(
  "the same $kind event sent twice came in 2 times and is acted on once",
  async ({ kind, first, another, ids }) => {
    const { post, receipts, deliveries } = await setUp({ kind });
    await runWorker();
    for (const event of [first, first, another]) await post(...event);
    await until(async () =>
      (await deliveries()).every(({ state }) => state === "delivered"),
    );

    const { total, newest } = await receipts();
    expect(total).toBe(2);
    expect(
      Object.fromEntries(
        newest.map(({ eventId, timesReceived }) => [eventId, timesReceived]),
      ),
    ).toEqual({ [ids[0]]: 2, [ids[1]]: 1 });
  },
);

test.each(['{"id":"order_9"}', '{"id":7}', "null", "not JSON", ""])(
  "an event with no ID of its sender is counted by our ID: %s",
  async (body) => {
    const { post, receipts, deliveries } = await setUp({ kind: "other" });
    await runWorker();
    await post(body);
    await post(body);
    await until(async () =>
      (await deliveries()).every(({ state }) => state === "delivered"),
    );

    const { newest } = await receipts();
    expect(newest.map(({ eventId }) => eventId).sort()).toEqual(
      (await deliveries()).map(({ eventId }) => eventId).sort(),
    );
    expect(newest).toMatchObject([{ timesReceived: 1 }, { timesReceived: 1 }]);
  },
);

test("the same event coming in many times at once is counted every time", async () => {
  const { post, receipts, deliveries } = await setUp();
  await Promise.all(Array.from({ length: 12 }, () => post()));
  await runWorker();
  await until(async () =>
    (await deliveries()).every(({ state }) => state === "delivered"),
  );

  expect(await receipts()).toMatchObject({
    total: 1,
    newest: [{ timesReceived: 12 }],
  });
});

test("what came in is listed newest first up to the limit, with the number of all events", async () => {
  const { app, post, receipts } = await setUp();
  await runWorker();
  for (const id of ["evt_1", "evt_2", "evt_3"]) {
    await post(`{"id":"${id}"}`);
    await until(async () =>
      (await receipts()).newest.some(({ eventId }) => eventId === id),
    );
  }

  const listed = async (limit: number) => {
    const { total, newest } = await receipts(app.id, limit);
    return { total, ids: newest.map(({ eventId }) => eventId) };
  };
  expect(await listed(2)).toEqual({ total: 3, ids: ["evt_3", "evt_2"] });
  expect(await listed(4)).toEqual({
    total: 3,
    ids: ["evt_3", "evt_2", "evt_1"],
  });
});

test("however many lines are asked for, no more than the most that a page shows are read", async () => {
  rules.testAppLinesAtMost = 2;
  const { app, post, receipts } = await setUp();
  await runWorker();
  for (const id of ["evt_1", "evt_2", "evt_3"]) await post(`{"id":"${id}"}`);
  await until(async () => (await receipts()).total === 3);

  const { total, newest } = await receipts(app.id, 1_000_000);
  expect(total).toBe(3);
  expect(newest).toHaveLength(2);
});

test("an unknown token gets a 404 and nothing is written down", async () => {
  const { account, app, post, deliveries } = await setUp();
  const wrong = await Promise.all(
    ["k7Qm2xVb9TfLw4Zr8NcJ6pHd", `${String(app.testAppToken)}/more`, ""].map(
      (path, index) =>
        addApp(prisma, {
          accountId: account.id,
          name: `Wrong ${String(index)}`,
          url: `${hosted.url}/${path}`,
        }),
    ),
  );
  await runWorker({ secondsBetweenTries: [600, 600, 600, 600] });
  await post();
  const replies = async () =>
    (await Promise.all(wrong.map(({ id }) => deliveries(id)))).map(
      ([delivery]) => delivery?.tries[0]?.replyCode,
    );
  await expect.poll(replies, { timeout: 12_000 }).toEqual(wrong.map(() => 404));
  await until(async () => (await deliveries())[0]?.state === "delivered");

  // Only what came in at the right address.
  expect(await prisma.testAppReceipt.findMany()).toMatchObject([
    { appId: app.id, timesReceived: 1 },
  ]);
});

test("a request that is not an event is turned away and not written down", async () => {
  const { app } = await setUp();
  const opened = await fetch(app.url);
  expect(opened.status).toBe(405);
  expect(await opened.text()).toBe("This URL only accepts events.");
  const withoutId = await fetch(app.url, { method: "POST", body: "{}" });
  expect(withoutId.status).toBe(400);

  expect(await prisma.testAppReceipt.count()).toBe(0);
  // No worker sent these two.
  asked.clear();
});

test("another account can neither turn the switch nor see what came in", async () => {
  const { app, post, receipts, deliveries } = await setUp();
  const other = await setUp();
  await expect(
    setTestAppSwitch(prisma, other.account.id, app.id, "failing"),
  ).rejects.toThrow();
  await runWorker();
  await post();
  await until(async () => (await deliveries())[0]?.state === "delivered");

  expect(await receipts()).toMatchObject({ total: 1 });
  expect(await other.receipts(app.id)).toEqual({ total: 0, newest: [] });
});

test("on Failing the route is paused after 3 failures in a row, and back on Working a check gets through and everything held is delivered", async () => {
  const { account, app, post, receipts, deliveries } = await setUp();
  await setTestAppSwitch(prisma, account.id, app.id, "failing");
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
  });
  const route = async () =>
    (await findApp(prisma, account.id, app.id))?.routes[0];
  await post();
  await until(async () => (await route())?.state === "paused");
  for (const id of ["evt_2", "evt_3", "evt_4"]) await post(`{"id":"${id}"}`);
  await until(async () => (await route())?.held === 4);

  await setTestAppSwitch(prisma, account.id, app.id, "working");
  await until(async () =>
    (await deliveries()).every(({ state }) => state === "delivered"),
  );
  await until(async () => (await route())?.state === "sending");

  const tries = (await deliveries()).flatMap((delivery) => delivery.tries);
  expect(
    tries.filter(({ outcome }) => outcome === "failure").length,
  ).toBeGreaterThanOrEqual(3);
  expect(
    tries.filter(
      ({ kind, outcome }) => kind === "check" && outcome === "success",
    ),
  ).toHaveLength(1);
  expect((await receipts()).total).toBe(4);
});

test("on Rate limited nothing goes out before the wait that the test app asks for, and back on Working everything held is delivered", async () => {
  const { account, app, post, receipts, deliveries } = await setUp();
  await setTestAppWait(prisma, account.id, app.id, 180);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 600],
    secondsBetweenChecks: 1,
  });
  await post();
  await until(
    async () => (await deliveries())[0]?.tries[0]?.outcome === "failure",
  );
  const [first] = await deliveries();
  expect(first?.tries).toMatchObject([
    {
      replyCode: 429,
      reason: null,
      replyText: "This test app is switched to Rate limited.",
    },
  ]);
  const requests = () => asked.get(app.url)?.requests ?? [];
  const waitIsOver = (requests()[0]?.at ?? Infinity) + 180_000;
  expect(Number(first?.nextTryAt)).toBeGreaterThanOrEqual(waitIsOver);

  const route = async () =>
    (await findApp(prisma, account.id, app.id))?.routes[0];
  for (const id of ["evt_2", "evt_3"]) await post(`{"id":"${id}"}`);
  await until(async () => (await route())?.state === "paused");
  // Three checks at the usual pace.
  await sleep(3_500);
  expect(requests()).toHaveLength(3);
  expect((await receipts()).total).toBe(3);
  const askedUntil = (await route())?.waitsUntil;
  expect(Number(askedUntil)).toBeGreaterThanOrEqual(waitIsOver);
  const { sentence, happeningNow } = await findHome(prisma, account.id, "UTC");
  expect(sentence).toBe("Test app 1 is rate limited.");
  expect(happeningNow[0]?.facts[0]).toContain(
    `The app asked us to wait. We try again at ${String(askedUntil?.toISOString().slice(11, 16))}.`,
  );

  await setTestAppSwitch(prisma, account.id, app.id, "working");
  await tryAppNow(prisma, queue, account.id, app.id);
  await until(async () =>
    (await deliveries()).every(({ state }) => state === "delivered"),
  );
}, 30_000);

test("a test app on Rate limited accepts events again by itself once its wait is over, and everything held is delivered", async () => {
  rules.testAppWaitsSeconds = [6];
  const { account, app, post, deliveries } = await setUp();
  await setTestAppSwitch(prisma, account.id, app.id, "rate_limited");
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 600],
    secondsBetweenChecks: 1,
  });
  const now = () => findApp(prisma, account.id, app.id);
  for (let number = 1; number <= 5; number += 1)
    await post(`{"id":"evt_${String(number)}"}`);
  await until(async () => (await now())?.state === "failing");
  expect(await now()).toMatchObject({
    isRateLimited: true,
    testAppSwitch: "rate_limited",
  });

  await until(
    async () =>
      (await deliveries()).every(({ state }) => state === "delivered"),
    20_000,
  );
  const tries = (await deliveries())
    .flatMap((delivery) => delivery.tries)
    .toSorted((one, other) => Number(one.startedAt) - Number(other.startedAt));
  const refused = tries.filter(({ replyCode }) => replyCode === 429).length;
  expect(refused).toBeGreaterThanOrEqual(3);
  expect(
    tries.slice(refused).map(({ kind, replyCode }) => [kind, replyCode]),
  ).toEqual([
    ["check", 200],
    ...Array.from({ length: 4 }, () => ["normal", 200]),
  ]);
  const requests = asked.get(app.url)?.requests ?? [];
  expect(requests).toHaveLength(refused + 5);
  expect(requests[refused]?.at).toBeGreaterThanOrEqual(
    (requests[0]?.at ?? Infinity) + 6_000,
  );
  expect(await now()).toMatchObject({
    state: "working",
    testAppSwitch: "working",
  });
}, 40_000);

/** Sends one request to the test app, as no worker does. Returns how long it asks to wait, or null when it accepts. */
async function ask(url: string) {
  const reply = await fetch(url, { method: "POST", body: '{"id":"evt_1"}' });
  const seconds = reply.headers.get("Retry-After");
  expect(reply.status).toBe(seconds === null ? 200 : 429);
  return seconds === null ? null : Number(seconds);
}

test("the wait of a test app starts at the first event it refuses, and its switch reads Working when it is over", async () => {
  rules.testAppWaitsSeconds = [2];
  const { account, app } = await setUp();
  const shown = async () => {
    const page = await findApp(prisma, account.id, app.id);
    const { apps } = await findSendersAndApps(prisma, account.id);
    expect(apps[0]?.testAppSwitch).toBe(page?.testAppSwitch);
    return page?.testAppSwitch;
  };
  for (let round = 0; round < 2; round += 1) {
    await setTestAppSwitch(prisma, account.id, app.id, "rate_limited");
    await sleep(2_100);
    expect(await shown()).toBe("rate_limited");
    expect(
      await Promise.all([ask(app.url), ask(app.url), ask(app.url)]),
    ).toEqual([2, 2, 2]);
    await sleep(1_100);
    expect(await ask(app.url)).toBe(1);
    expect(await shown()).toBe("rate_limited");
    await sleep(1_000);
    // No request came in since.
    expect(await shown()).toBe("working");
  }
  expect(await ask(app.url)).toBeNull();
  asked.clear();
}, 20_000);

test("a test app on Rate limited asks for 90 seconds until its owner picks another of the three waits", async () => {
  const { account, app } = await setUp();
  const other = await setUp();
  await setTestAppSwitch(prisma, account.id, app.id, "rate_limited");
  expect(await ask(app.url)).toBe(90);
  // A new choice starts a fresh wait.
  await setTestAppWait(prisma, account.id, app.id, 600);
  expect(await ask(app.url)).toBe(600);
  await expect(setTestAppWait(prisma, account.id, app.id, 45)).rejects.toThrow(
    "The wait of a test app can't be 45 seconds",
  );
  await expect(
    setTestAppWait(prisma, other.account.id, app.id, 90),
  ).rejects.toThrow();
  expect(await ask(app.url)).toBeGreaterThan(500);
  asked.clear();
});
