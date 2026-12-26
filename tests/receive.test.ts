import { exec } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  Agent,
  type ClientRequest,
  request as httpRequest,
  type IncomingMessage,
} from "node:http";
import { connect, createServer, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { addApp, addSender, createAccount } from "database/account";
import { createPrisma, type SenderKind } from "database/client";
import { rules } from "database/rules";
import pg from "pg";
import { createReceiver } from "receiver/receive";
import { serve } from "receiver/serve";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createOwnDatabase } from "./own-database.ts";

const testDatabaseUrl = await createOwnDatabase();
const pool = new pg.Pool({ connectionString: testDatabaseUrl });
const prisma = createPrisma(pool);
const receiver = createReceiver(testDatabaseUrl);
let served: Awaited<ReturnType<typeof serve>>;

beforeAll(async () => {
  served = await serve(receiver.fetch);
});

afterAll(async () => {
  await served.close();
  await receiver.close();
  await prisma.$disconnect();
  await pool.end();
});

const newAccount = () =>
  createAccount(prisma, {
    clerkUserId: `user_${randomUUID()}`,
    email: "riya@shop.in",
    hasRealInbox: true,
  });

const post = (
  path: string,
  body: string | Uint8Array<ArrayBuffer>,
  headers: Record<string, string> = {},
) => fetch(served.url + path, { method: "POST", body, headers });

const answerTo = (upload: ClientRequest) =>
  new Promise<IncomingMessage>((resolve, reject) => {
    upload.on("response", resolve).on("error", reject);
  });

const eventsOf = (senderId: string) =>
  prisma.event.findMany({
    where: { senderId },
    orderBy: { id: "asc" },
    include: { deliveries: { orderBy: { number: "asc" } } },
  });

async function newSender(kind: SenderKind = "stripe") {
  const account = await newAccount();
  return addSender(prisma, { accountId: account.id, kind, name: "A sender" });
}

async function newRoute(kind: SenderKind = "stripe") {
  const sender = await newSender(kind);
  const app = await addApp(prisma, {
    accountId: sender.accountId,
    name: "Orders app",
    url: "https://orders.shop.in",
  });
  return { sender, app };
}

async function countRows() {
  const { rows } = await pool.query<{
    events: number;
    deliveries: number;
    jobs: number;
  }>(
    `select (select count(*)::int from "Event") as events,
            (select count(*)::int from "Delivery") as deliveries,
            (select count(*)::int from pgboss.job) as jobs`,
  );
  return rows[0];
}

type JobRow = {
  id: string;
  data: unknown;
  group_id: string;
  priority: number;
  state: string;
};

async function jobsOf(deliveries: { id: string }[]) {
  const { rows } = await pool.query<JobRow>(
    `select id, data, group_id, priority, state from pgboss.job where name = 'deliveries' and data ->> 'deliveryId' = any($1)`,
    [deliveries.map((delivery) => delivery.id)],
  );
  return rows;
}

test("an event is saved with one delivery per app and one job per delivery, and only then answered", async () => {
  const account = await newAccount();
  const stripe = await addSender(prisma, {
    accountId: account.id,
    kind: "stripe",
    name: "Stripe",
  });
  const orders = await addApp(prisma, {
    accountId: account.id,
    name: "Orders app",
    url: "https://orders.shop.in/events",
  });
  const analytics = await addApp(prisma, {
    accountId: account.id,
    name: "Analytics app",
    url: "https://analytics.shop.in",
  });

  const body =
    '{"id":"evt_1","type":"payment_intent.succeeded","data":{"object":{"receipt_email":"Meera@shop.in"}}}';
  const answer = await post(`/stripe/${stripe.token}`, body, {
    "Stripe-Signature": "t=1,v1=abc",
  });
  expect(answer.status).toBe(200);

  const [event, ...others] = await eventsOf(stripe.id);
  expect(others).toEqual([]);
  expect(event).toMatchObject({
    accountId: account.id,
    bodyText: body.toLowerCase(),
    type: "payment_intent.succeeded",
    senderEventId: "evt_1",
    customerEmail: "meera@shop.in",
  });
  expect(event?.headers).toContainEqual(["stripe-signature", "t=1,v1=abc"]);
  expect(event?.id[14]).toBe("7");

  const deliveries = event?.deliveries ?? [];
  expect(deliveries.map((delivery) => delivery.appId).sort()).toEqual(
    [orders.id, analytics.id].sort(),
  );
  for (const delivery of deliveries)
    expect(delivery).toMatchObject({ state: "waiting", triesLeft: 5 });

  const jobs = await jobsOf(deliveries);
  expect(jobs).toHaveLength(2);
  for (const delivery of deliveries) {
    expect(jobs).toContainEqual({
      id: delivery.jobId,
      data: { deliveryId: delivery.id },
      group_id: delivery.appId,
      priority: -delivery.number,
      state: "created",
    });
  }
});

test("every event has its deliveries in the order the apps were added, however Postgres reads the routes", async () => {
  const account = await newAccount();
  const accountId = account.id;
  const { id, token } = await addSender(prisma, {
    accountId,
    kind: "stripe",
    name: "A sender",
  });
  const added: string[] = [];
  for (const name of ["Orders app", "Analytics app"]) {
    const app = await addApp(prisma, { accountId, name, url: "https://a.in" });
    added.push(app.id);
  }
  // Without an order, Postgres gives a small table as it is stored once it has counted its rows, and a changed row last.
  await prisma.route.updateMany({
    where: { appId: added[0] },
    data: { failuresInARow: 1 },
  });
  await pool.query('analyze "Route"');
  await post(`/stripe/${token}`, "{}");

  const [event] = await eventsOf(id);
  expect(event?.deliveries.map(({ appId }) => appId)).toEqual(added);
});

test("the body is kept byte for byte, also when it is not text", async () => {
  const { sender } = await newRoute("other");
  const body = Uint8Array.of(0x00, 0xff, 0xfe, 0xc3, 0x28, 0x0d, 0x0a, 0x00);
  expect((await post(`/other/${sender.token}`, body)).status).toBe(200);

  const [event] = await eventsOf(sender.id);
  expect(event?.body).toEqual(body);
  expect(event?.bodyText).toBeNull();
  expect(event?.deliveries).toHaveLength(1);
});

test("what Vercel adds for itself is not saved, and a signature that Vercel sent as the sender is", async () => {
  const { sender } = await newRoute("other");
  await post(`/other/${sender.token}`, "{}", {
    "X-Vercel-OIDC-Token": "secret",
    "X-Vercel-SC-Headers": '{"Authorization":"Bearer secret"}',
    "X-Vercel-Proxy-Signature": "Bearer secret",
    Forwarded: "for=203.0.113.7;proto=https;sig=secret",
    "X-Vercel-Signature": "abc",
  });

  const [event] = await eventsOf(sender.id);
  expect(JSON.stringify(event?.headers)).not.toContain("secret");
  expect(event?.headers).toContainEqual(["x-vercel-signature", "abc"]);
});

test("a body that is not JSON, an event with no email and a repeated event are each saved", async () => {
  const { sender } = await newRoute();
  const bodies = [
    "not JSON",
    '{"id":"evt_2","type":"payout.paid"}',
    '{"id":"evt_2","type":"payout.paid"}',
    "",
  ];
  for (const body of bodies)
    expect((await post(`/stripe/${sender.token}`, body)).status).toBe(200);

  const events = await eventsOf(sender.id);
  expect(
    events.map((event) => [
      event.bodyText,
      event.senderEventId,
      event.customerEmail,
    ]),
  ).toEqual([
    ["not json", null, null],
    ['{"id":"evt_2","type":"payout.paid"}', "evt_2", null],
    ['{"id":"evt_2","type":"payout.paid"}', "evt_2", null],
    ["", null, null],
  ]);
  expect(
    await jobsOf(events.flatMap((event) => event.deliveries)),
  ).toHaveLength(4);
});

test.each([
  ["one byte under", 4_499_999],
  ["exactly at", 4_500_000],
])("a body %s the limit is saved whole and in time", async (_where, bytes) => {
  const { sender } = await newRoute("other");
  // Random, because it is the most work for the search's index.
  const body = randomBytes(3_375_000).toString("base64").slice(0, bytes);
  expect(body).toHaveLength(bytes);
  expect((await post(`/other/${sender.token}`, body)).status).toBe(200);
  const [event] = await eventsOf(sender.id);
  expect(event && Buffer.from(event.body).equals(Buffer.from(body))).toBe(true);
  expect(event?.deliveries).toHaveLength(1);
});

test("a body one byte over the limit is refused with a 413 and nothing of it is saved", async () => {
  const { sender } = await newRoute("other");
  const before = await countRows();
  const answer = await post(
    `/other/${sender.token}`,
    new Uint8Array(4_500_001),
  );
  expect([answer.status, await answer.text()]).toEqual([
    413,
    "This event is larger than 4.5 MB and was not saved.",
  ]);
  expect(await countRows()).toEqual(before);
});

test("a body that is said to be over the limit is refused before it arrives", async () => {
  const { sender } = await newRoute("other");
  const before = await countRows();
  const upload = httpRequest(`${served.url}/other/${sender.token}`, {
    method: "POST",
    headers: { "Content-Length": 4_500_001 },
  });
  upload.flushHeaders();
  const answer = await answerTo(upload);
  upload.on("error", () => undefined).destroy();
  expect(answer.statusCode).toBe(413);
  expect(await countRows()).toEqual(before);
});

test.each([
  ["no Content-Length", undefined],
  ["a Content-Length that is not true", "2"],
])(
  "a body over the limit with %s is refused while it still arrives",
  async (_which, claimed) => {
    const { sender } = await newRoute("other");
    const before = await countRows();
    const host = await serve((request) => {
      // Node itself cuts a body off at its Content-Length, so a false one can only come from the host.
      if (claimed) request.headers.set("Content-Length", claimed);
      return receiver.fetch(request);
    });
    try {
      const upload = httpRequest(`${host.url}/other/${sender.token}`, {
        method: "POST",
      });
      upload.write(Buffer.alloc(4_500_001));
      const answer = await answerTo(upload);
      upload.on("error", () => undefined).destroy();
      expect(answer.statusCode).toBe(413);
      expect(await countRows()).toEqual(before);
    } finally {
      await host.close();
    }
  },
);

test("an event whose sender's ID is very long is saved", async () => {
  const { sender } = await newRoute();
  // Random, because Postgres would make a repeated letter small enough for any index.
  const id = randomBytes(6_000).toString("base64");
  const reply = await post(`/stripe/${sender.token}`, JSON.stringify({ id }));
  expect(reply.status).toBe(200);
  expect(await eventsOf(sender.id)).toMatchObject([{ senderEventId: id }]);
});

test("only a POST to the receiving URL of a sender is accepted, and nothing else is saved", async () => {
  const { sender } = await newRoute();
  const before = await countRows();

  for (const method of ["GET", "PUT", "DELETE"]) {
    const answer = await fetch(`${served.url}/stripe/${sender.token}`, {
      method,
    });
    expect(answer.status).toBe(405);
    expect(await answer.text()).toBe("This URL only accepts events.");
  }
  const wrongPaths = [
    "/stripe/k7Qm2xVb9TfLw4Zr8NcJ6pHd",
    `/shopify/${sender.token}`,
    `/paypal/${sender.token}`,
    `/stripe/${sender.token.slice(1)}`,
    `/stripe/${sender.token}/more`,
    `/${sender.token}`,
    "/stripe/",
    "/",
  ];
  for (const path of wrongPaths)
    expect((await post(path, "{}")).status, path).toBe(404);

  expect(await countRows()).toEqual(before);
});

test("a route that is off gets no delivery, and the other route still does", async () => {
  const { sender, app } = await newRoute();
  const other = await addApp(prisma, {
    accountId: sender.accountId,
    name: "Analytics app",
    url: "https://analytics.shop.in",
  });
  await prisma.route.updateMany({
    where: { appId: app.id },
    data: { isOn: false, turnedOffAt: new Date() },
  });

  expect((await post(`/stripe/${sender.token}`, "{}")).status).toBe(200);
  const [event] = await eventsOf(sender.id);
  expect(event?.deliveries.map((delivery) => delivery.appId)).toEqual([
    other.id,
  ]);
});

test("a sender that goes to no app still has its event saved", async () => {
  const sender = await newSender("github");
  expect((await post(`/github/${sender.token}`, "{}")).status).toBe(200);

  const [event] = await eventsOf(sender.id);
  expect(event?.deliveries).toEqual([]);
});

test("an app paused by its owner still gets a delivery", async () => {
  const { sender, app } = await newRoute();
  await prisma.app.update({
    where: { id: app.id },
    data: { pausedByOwnerAt: new Date() },
  });
  expect((await post(`/stripe/${sender.token}`, "{}")).status).toBe(200);

  const [event] = await eventsOf(sender.id);
  expect(event?.deliveries).toHaveLength(1);
});

test("events never reach another account", async () => {
  const mine = await newRoute();
  const theirs = await newRoute();
  await post(`/stripe/${mine.sender.token}`, "{}");

  const [event] = await eventsOf(mine.sender.id);
  expect(event?.accountId).toBe(mine.sender.accountId);
  expect(event?.deliveries.map((delivery) => delivery.appId)).toEqual([
    mine.app.id,
  ]);
  expect(await eventsOf(theirs.sender.id)).toEqual([]);
});

test("a sender has its own token of 24 letters and digits, and goes to an app once", async () => {
  const { sender, app } = await newRoute();
  const second = await addSender(prisma, {
    accountId: sender.accountId,
    kind: "stripe",
    name: "Second Stripe",
  });
  expect(sender.token).toMatch(/^[A-Za-z0-9]{24}$/);
  expect(second.token).not.toBe(sender.token);

  await expect(
    prisma.sender.update({
      where: { id: second.id },
      data: { token: sender.token },
    }),
  ).rejects.toThrow("token");
  await expect(
    prisma.route.create({ data: { senderId: sender.id, appId: app.id } }),
  ).rejects.toThrow("appId");
});

test("a sender and an app added at the same moment always get their route", async () => {
  const account = await newAccount();
  const added = Array.from({ length: 5 }, (_, i) => [
    addSender(prisma, {
      accountId: account.id,
      kind: "stripe",
      name: `Sender ${String(i)}`,
    }),
    addApp(prisma, {
      accountId: account.id,
      name: `App ${String(i)}`,
      url: "https://orders.shop.in",
    }),
  ]);
  await Promise.all(added.flat());
  expect(
    await prisma.route.count({
      where: { sender: { accountId: account.id }, isOn: true },
    }),
  ).toBe(25);
});

test("a test can change the numbers of the rules", async () => {
  const { sender } = await newRoute();
  const decided = rules.triesPerDelivery;
  rules.triesPerDelivery = 2;
  try {
    await post(`/stripe/${sender.token}`, "{}");
  } finally {
    rules.triesPerDelivery = decided;
  }
  const [event] = await eventsOf(sender.id);
  expect(event?.deliveries).toMatchObject([{ triesLeft: 2 }]);
});

test.each([
  ["the job is saved", "create trigger refuse before insert on pgboss.job"],
  [
    "the transaction commits",
    'create constraint trigger refuse after insert on "Event" deferrable initially deferred',
  ],
])(
  "a save that fails when %s leaves no event, no delivery and no job",
  async (_when, trigger) => {
    const { sender } = await newRoute();
    const before = await countRows();

    await pool.query(`
    create function refuse() returns trigger language plpgsql as $$ begin raise exception 'refused by the test'; end $$;
    ${trigger} for each row execute function refuse()`);
    try {
      expect((await post(`/stripe/${sender.token}`, "{}")).status).toBe(503);
      expect(await countRows()).toEqual(before);
    } finally {
      await pool.query("drop function refuse cascade");
    }

    expect((await post(`/stripe/${sender.token}`, "{}")).status).toBe(200);
    expect(await eventsOf(sender.id)).toHaveLength(1);
  },
);

test("a save that Postgres holds up is answered with a 503 in under 5 seconds and is not saved later", async () => {
  const { sender } = await newRoute();
  await pool.query(`
    create function dawdle() returns trigger language plpgsql as $$ begin perform pg_sleep(2.4); return new; end $$;
    create trigger dawdle before insert on "Event" for each row execute function dawdle();
    create trigger dawdle before insert on "Delivery" for each row execute function dawdle()`);
  const startedAt = performance.now();
  try {
    expect((await post(`/stripe/${sender.token}`, "{}")).status).toBe(503);
    expect(performance.now() - startedAt).toBeLessThan(5_000);
    await sleep(1_000);
  } finally {
    await pool.query("drop function dawdle cascade");
  }
  expect(await eventsOf(sender.id)).toEqual([]);
});

test("a save whose commit is still on its way at 4.5 seconds is not kept after the 503", async () => {
  const { sender } = await newRoute();
  await pool.query(`
    create function dawdle() returns trigger language plpgsql as $$ begin perform pg_sleep(tg_argv[0]::float); return new; end $$;
    create trigger dawdle before insert on "Event" for each row execute function dawdle(2.1);
    create trigger dawdle before insert on "Delivery" for each row execute function dawdle(2.1);
    create constraint trigger dawdle_at_commit after insert on "Event" deferrable initially deferred
      for each row execute function dawdle(0.6)`);
  try {
    expect((await post(`/stripe/${sender.token}`, "{}")).status).toBe(503);
    await sleep(1_000);
  } finally {
    await pool.query("drop function dawdle cascade");
  }
  expect(await eventsOf(sender.id)).toEqual([]);
});

test("a body that arrives too slowly is answered with a 503 in under 5 seconds and is not saved later", async () => {
  const { sender } = await newRoute();
  const upload = httpRequest(`${served.url}/stripe/${sender.token}`, {
    method: "POST",
    headers: { "Content-Length": 2 },
  });
  const startedAt = performance.now();
  upload.write("{");
  const answer = await answerTo(upload);
  expect(answer.statusCode).toBe(503);
  expect(performance.now() - startedAt).toBeLessThan(5_000);

  upload.end("}");
  await sleep(500);
  upload.destroy();
  expect(await eventsOf(sender.id)).toEqual([]);
});

test("Vercel is asked to keep the function alive until a save that was given up on is undone", async () => {
  const { sender } = await newRoute();
  const kept: Promise<unknown>[] = [];
  const vercel = Symbol.for("@vercel/request-context");
  Reflect.set(globalThis, vercel, {
    get: () => ({ waitUntil: (work: Promise<unknown>) => kept.push(work) }),
  });
  await pool.query(`
    create function dawdle() returns trigger language plpgsql as $$ begin perform pg_sleep(2.4); return new; end $$;
    create trigger dawdle before insert on "Event" for each row execute function dawdle();
    create trigger dawdle before insert on "Delivery" for each row execute function dawdle()`);
  try {
    expect((await post(`/stripe/${sender.token}`, "{}")).status).toBe(503);
    expect(kept).toHaveLength(1);
    await Promise.allSettled(kept);
    const { rows } = await pool.query(
      "select state from pg_stat_activity where datname = current_database() and xact_start is not null and pid <> pg_backend_pid()",
    );
    expect(rows).toEqual([]);
  } finally {
    Reflect.deleteProperty(globalThis, vercel);
    await pool.query("drop function dawdle cascade");
  }
});

test("a request with a large body that is refused does not break the next one on the same connection", async () => {
  const { sender } = await newRoute();
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const ports = new Set<number | undefined>();
  const send = async (method: string, body: Buffer, headers = {}) => {
    const upload = httpRequest(`${served.url}/stripe/${sender.token}`, {
      method,
      agent,
      headers,
    });
    upload.end(body);
    const answer = await answerTo(upload);
    ports.add(answer.socket.localPort);
    await once(answer.resume(), "end");
    return answer.statusCode;
  };
  expect(await send("PUT", Buffer.alloc(1_000_000))).toBe(405);
  expect(await send("POST", Buffer.from("{}"))).toBe(200);
  expect(await send("POST", Buffer.alloc(12_000_000))).toBe(413);
  expect(await send("POST", Buffer.from("{}"))).toBe(200);
  const inChunks = { "Transfer-Encoding": "chunked" };
  expect(await send("POST", Buffer.alloc(12_000_000), inChunks)).toBe(413);
  expect(await send("POST", Buffer.from("{}"))).toBe(200);
  expect(ports.size).toBe(1);
  agent.destroy();
});

test("a body that passes the limit only after the 503 does not break the next request on the same connection", async () => {
  const { sender } = await newRoute();
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const start = () =>
    httpRequest(`${served.url}/stripe/${sender.token}`, {
      method: "POST",
      agent,
    });
  try {
    const slow = start();
    slow.write("{");
    const late = await answerTo(slow);
    expect(late.statusCode).toBe(503);
    const port = late.socket.localPort;
    late.resume();
    slow.end(Buffer.alloc(12_000_000));

    const next = start();
    next.end("{}");
    const answer = await answerTo(next);
    expect(answer.statusCode).toBe(200);
    expect(answer.socket.localPort).toBe(port);
  } finally {
    agent.destroy();
  }
  expect(await eventsOf(sender.id)).toMatchObject([{ bodyText: "{}" }]);
});

test.each([
  "?sslmode=no-verify",
  "?sslmode=require&uselibpqcompat=true",
  "?pgbouncer=true&ssl=0",
])("a database URL with %s is refused", (query) => {
  expect(() =>
    createReceiver(`postgresql://user:password@localhost/postgres${query}`),
  ).toThrow("turns off");
});

describe("when the connection to Postgres is bad", () => {
  // The 8 bytes with which a Postgres client asks "can we encrypt?". The servers below answer no.
  const askToEncrypt = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]);

  /** Serves a receiver that reaches Postgres on another port. */
  async function receiverThrough(
    databasePort: number,
    query = "?sslmode=disable",
  ) {
    const databaseUrl = new URL(testDatabaseUrl);
    databaseUrl.port = String(databasePort);
    databaseUrl.search = query;
    const cutOff = createReceiver(databaseUrl.href);
    const { url, close } = await serve(cutOff.fetch);
    return {
      async post(token: string) {
        const startedAt = performance.now();
        const { status } = await fetch(`${url}/stripe/${token}`, {
          method: "POST",
          body: "{}",
        });
        return { status, seconds: (performance.now() - startedAt) / 1000 };
      },
      async close() {
        await close();
        await cutOff.close();
      },
    };
  }

  async function listen(onConnection: (socket: Socket) => void, port = 0) {
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => socket.destroy());
      onConnection(socket);
    });
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("The server has no port");
    const close = async () => {
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, "close");
    };
    return { port: address.port, close };
  }

  /** Stands between a receiver and Postgres. A connection it silences stays open and never answers again. */
  async function listenInFrontOfPostgres(port = 0) {
    const connections = new Set<() => void>();
    let silenceOn: string | undefined;
    let cutOn: string | undefined;
    const proxy = await listen((socket) => {
      const postgres = connect(
        Number(new URL(testDatabaseUrl).port),
        "127.0.0.1",
      );
      let silent = false;
      connections.add(() => (silent = true));
      postgres.on("error", () => socket.destroy());
      socket.on("close", () => postgres.destroy());
      socket.on("data", (data) => {
        if (cutOn && data.includes(cutOn)) {
          cutOn = undefined;
          socket.destroy();
          return;
        }
        if (silenceOn && data.includes(silenceOn)) silent = true;
        if (!silent) postgres.write(data);
      });
      postgres.on("data", (data) => {
        if (!silent) socket.write(data);
      });
    }, port);
    return {
      ...proxy,
      silenceOpenConnections: () => {
        for (const silence of connections) silence();
      },
      silenceConnectionsThatSend: (sql: string | undefined) => {
        silenceOn = sql;
      },
      cutNextConnectionThatSends: (sql: string) => {
        cutOn = sql;
      },
    };
  }

  async function freePort() {
    const { port, close } = await listen(() => undefined);
    await close();
    return port;
  }

  test("it answers 503 after about 3 seconds when the connection is refused", async () => {
    const { sender } = await newRoute();
    const receiver = await receiverThrough(await freePort());
    const { status, seconds } = await receiver.post(sender.token);
    await receiver.close();
    expect(status).toBe(503);
    expect(seconds).toBeGreaterThan(2.5);
    expect(seconds).toBeLessThan(4);
  });

  test("it answers 503 after about 3 seconds when nothing answers", async () => {
    const { sender } = await newRoute();
    const silent = await listen(() => undefined);
    const receiver = await receiverThrough(silent.port);
    const { status, seconds } = await receiver.post(sender.token);
    await receiver.close();
    await silent.close();
    expect(status).toBe(503);
    expect(seconds).toBeGreaterThan(2.5);
    expect(seconds).toBeLessThan(4);
  });

  test("it saves the event when Postgres is back within those 3 seconds", async () => {
    const { sender } = await newRoute();
    const port = await freePort();
    const receiver = await receiverThrough(port);
    const answer = receiver.post(sender.token);
    await sleep(1_000);
    const back = await listenInFrontOfPostgres(port);
    expect((await answer).status).toBe(200);
    await receiver.close();
    await back.close();
    expect(await eventsOf(sender.id)).toHaveLength(1);
  });

  test.each([1, 10])(
    "when all 10 open connections went silent, %i events at once are saved over new ones",
    async (events) => {
      const { sender } = await newRoute();
      const proxy = await listenInFrontOfPostgres();
      const receiver = await receiverThrough(proxy.port);
      const post = async (count: number) =>
        (
          await Promise.all(
            Array.from({ length: count }, () => receiver.post(sender.token)),
          )
        ).map(({ status }) => status);
      expect(await post(10)).toEqual(Array(10).fill(200));

      proxy.silenceOpenConnections();
      expect(await post(events)).toEqual(Array(events).fill(200));

      await receiver.close();
      await proxy.close();
    },
  );

  test("10 events at once are saved although the query that loads the queues failed at the start", async () => {
    const { sender } = await newRoute();
    const proxy = await listenInFrontOfPostgres();
    const receiver = await receiverThrough(proxy.port);
    proxy.cutNextConnectionThatSends("FROM pgboss.queue");

    const answers = await Promise.all(
      Array.from({ length: 10 }, () => receiver.post(sender.token)),
    );
    expect(answers.map(({ status }) => status)).toEqual(Array(10).fill(200));

    await receiver.close();
    await proxy.close();
  });

  test("connections that went silent in the middle of a save are replaced too", async () => {
    const { sender } = await newRoute();
    const proxy = await listenInFrontOfPostgres();
    const receiver = await receiverThrough(proxy.port);
    const postTen = async () =>
      (
        await Promise.all(
          Array.from({ length: 10 }, () => receiver.post(sender.token)),
        )
      ).map(({ status }) => status);

    proxy.silenceConnectionsThatSend('INSERT INTO "public"."Event"');
    expect(await postTen()).toEqual(Array(10).fill(503));
    proxy.silenceConnectionsThatSend(undefined);
    await sleep(2_500);
    expect(await postTen()).toEqual(Array(10).fill(200));

    await receiver.close();
    await proxy.close();
  });

  test("a save that Postgres finishes long after the 503 is not committed with the next event", async () => {
    const { sender } = await newRoute();
    const receiver = await receiverThrough(
      Number(new URL(testDatabaseUrl).port),
    );
    expect((await receiver.post(sender.token)).status).toBe(200);

    const lock = await pool.connect();
    await lock.query('begin; lock table "Event"');
    expect((await receiver.post(sender.token)).status).toBe(503);
    await sleep(3_000);
    await lock.query("commit");
    lock.release();

    expect((await receiver.post(sender.token)).status).toBe(200);
    await receiver.close();
    expect(await eventsOf(sender.id)).toHaveLength(2);
  });

  test("nothing is sent over a connection that is not encrypted", async () => {
    const { sender } = await newRoute();
    const received: Buffer[] = [];
    const plain = await listen((socket) => {
      socket.on("data", (data: Buffer) => {
        received.push(data);
        socket.write("N");
      });
    });
    const receiver = await receiverThrough(plain.port, "?pgbouncer=true");
    expect((await receiver.post(sender.token)).status).toBe(503);
    await receiver.close();
    await plain.close();

    expect(received.length).toBeGreaterThan(0);
    for (const data of received) expect(data).toEqual(askToEncrypt);
  });

  test("a migration sends nothing over a connection that is not encrypted", async () => {
    const received: Buffer[] = [];
    const plain = await listen((socket) => {
      socket.on("data", (data: Buffer) => {
        received.push(data);
        socket.write("N");
      });
    });
    const migrate = promisify(exec)("pnpm --filter database run migrate", {
      env: {
        ...process.env,
        DIRECT_URL: `postgresql://user:password@127.0.0.1:${String(plain.port)}/postgres?sslmode=verify-full`,
        DO_NOT_TRACK: "1",
      },
    });
    await expect(migrate).rejects.toThrow();
    await plain.close();
    expect(received.length).toBeGreaterThan(0);
    for (const data of received) expect(data).toEqual(askToEncrypt);
  });
});
