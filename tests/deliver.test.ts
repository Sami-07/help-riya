import { createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import type { SenderKind } from "database/client";
import { expect, test } from "vitest";
import {
  apps,
  CLOCK_SLACK_MS,
  databaseUrl,
  openJobs,
  pool,
  prisma,
  runWorker,
  secondShortest,
  sendTo,
  until,
  worker,
} from "./event-path.ts";
import { openGate } from "./gate.ts";
import { playApps } from "./play-apps.ts";

test("an event reaches its app in one request and is then Delivered", async () => {
  const app = apps.add();
  const { post, finished, onlyDelivery } = await sendTo([app.url]);
  await runWorker();
  await post('{"id":"evt_1"}');
  await finished();

  const { event, delivery } = await onlyDelivery();
  expect(app.requests).toHaveLength(1);
  expect(app.requests[0]).toMatchObject({ method: "POST", eventId: event.id });
  expect(delivery).toMatchObject({
    state: "delivered",
    finishedAt: expect.any(Date) as Date,
    nextTryAt: null,
    jobId: null,
    tries: [
      {
        kind: "normal",
        resend: 0,
        pauseNumber: 0,
        outcome: "success",
        replyCode: 200,
        reason: null,
        replyText: "OK",
      },
    ],
  });
  expect(await openJobs()).toEqual([]);
});

const hmac = (
  secret: string,
  encoding: "hex" | "base64",
  ...signed: (string | Buffer)[]
) => {
  const digest = createHmac("sha256", secret);
  for (const part of signed) digest.update(part);
  return digest.digest(encoding);
};

// Bytes that no JSON or text library gives back the same: odd spaces, an escape, a number with zeros, a byte that is not UTF-8.
const oddBody = Buffer.concat([
  Buffer.from(
    '{ "id" : "evt_1",\r\n\t"total":1.00, "name":"Ri\\u0079a \u20b9" }  \n',
  ),
  Buffer.from([0xff]),
]);
const secret = "It's a Secret to Everybody";

test.each<{
  kind: SenderKind;
  sign: (body: Buffer) => Record<string, string>;
  isSigned: (headers: Record<string, unknown>, body: Buffer) => boolean;
}>([
  {
    // https://docs.stripe.com/webhooks?verify=verify-manually#verify-manually
    kind: "stripe",
    sign: (body) => {
      const time = String(Math.floor(Date.now() / 1000));
      return {
        "Stripe-Signature": `t=${time},v1=${hmac(secret, "hex", `${time}.`, body)},v0=${"0".repeat(64)}`,
      };
    },
    isSigned: (headers, body) => {
      const entries = String(headers["stripe-signature"]).split(",");
      const time = entries.find((entry) => entry.startsWith("t="))?.slice(2);
      return entries.includes(
        `v1=${hmac(secret, "hex", `${time ?? ""}.`, body)}`,
      );
    },
  },
  {
    // https://shopify.dev/docs/apps/build/webhooks/verify-deliveries#hmac-verification
    kind: "shopify",
    sign: (body) => ({ "X-Shopify-Hmac-Sha256": hmac(secret, "base64", body) }),
    isSigned: (headers, body) =>
      headers["x-shopify-hmac-sha256"] === hmac(secret, "base64", body),
  },
  {
    // https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
    kind: "github",
    sign: (body) => ({
      "X-Hub-Signature-256": `sha256=${hmac(secret, "hex", body)}`,
    }),
    isSigned: (headers, body) =>
      headers["x-hub-signature-256"] === `sha256=${hmac(secret, "hex", body)}`,
  },
])(
  "a signature from $kind still checks out at the app",
  async ({ kind, sign, isSigned }) => {
    const app = apps.add();
    const { post, finished } = await sendTo([app.url], kind);
    await runWorker();
    await post(new Uint8Array(oddBody), sign(oddBody));
    await finished();

    const [request] = app.requests;
    expect(request?.body.equals(oddBody)).toBe(true);
    expect(isSigned(request?.headers ?? {}, request?.body ?? Buffer.of())).toBe(
      true,
    );
    expect(isSigned(request?.headers ?? {}, Buffer.from("{}"))).toBe(false);
  },
);

test("the signatures in these tests are made as GitHub's published example is", () => {
  // https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries#testing-the-webhook-payload-validation
  expect(hmac(secret, "hex", "Hello, World!")).toBe(
    "757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17",
  );
});

test("the app gets the sender's headers and ours, and none of the connection's or our hosts'", async () => {
  const app = apps.add();
  const { post, finished, onlyDelivery } = await sendTo([app.url]);
  await post("{}", {
    "Content-Type": "application/json; charset=utf-8",
    "User-Agent": "Stripe/1.0 (+https://stripe.com/docs/webhooks)",
    "X-Custom": "a, b",
    "X-Invocation-Id": "abc",
  });
  // The receiver, its server or fetch do not let these through, so they are put on the saved event.
  const { event } = await onlyDelivery();
  const added = Object.entries({
    host: "hooks.trycatchup.cloud",
    "content-length": "9999",
    connection: "close",
    "transfer-encoding": "chunked",
    trailer: "X-Checksum",
    expect: "100-continue",
    "keep-alive": "timeout=5",
    upgrade: "h2c",
    "x-forwarded-for": "203.0.113.7",
    "x-forwarded-host": "hooks.trycatchup.cloud",
    "x-forwarded-proto": "https",
    "x-real-ip": "203.0.113.7",
    "x-vercel-id": "bom1::abc",
    forwarded: "for=203.0.113.7",
    "catchup-event-id": "made up by the sender",
  });
  await prisma.event.update({
    where: { id: event.id },
    data: {
      headers: [
        ...(Array.isArray(event.headers) ? event.headers : []),
        ...added,
      ],
    },
  });
  await runWorker();
  await finished();

  const headers = app.requests[0]?.headers ?? {};
  expect(headers).toMatchObject({
    "content-type": "application/json; charset=utf-8",
    "user-agent": "Stripe/1.0 (+https://stripe.com/docs/webhooks)",
    "x-custom": "a, b",
    "catchup-event-id": event.id,
    "catchup-received-at": event.receivedAt.toISOString(),
    host: new URL(app.url).host,
    "content-length": "2",
  });
  const received = Object.entries(headers).map(
    ([name, value]) => `${name}: ${String(value)}`,
  );
  for (const [name, value] of added)
    expect(received).not.toContain(`${name}: ${value}`);
  expect(headers).not.toHaveProperty("x-invocation-id");
});

test("an event that keeps failing gets 5 tries at the set gaps and is Stuck, the others get through and the route is never paused", async () => {
  const app = apps.add();
  const { post, events, finished, routeTo } = await sendTo([app.url]);
  const secondsBetweenTries = [1, 2, 3, 4];
  await runWorker({ secondsBetweenTries });
  app.answer = ({ body }) =>
    body.toString() === "bad"
      ? { status: 429, headers: { "Retry-After": "0" } }
      : undefined;
  await post("bad");
  for (let number = 0; number < 20; number += 1) {
    await post(`good ${String(number)}`);
    await sleep(500);
  }
  await until(async () => (await openJobs()).length === 0, 14_000);
  await finished();

  const requests = app.requests.filter(({ body }) => body.toString() === "bad");
  expect(requests).toHaveLength(5);
  const lateBy = secondsBetweenTries.map(
    (gap, index) =>
      (requests[index + 1]?.at ?? 0) - (requests[index]?.at ?? 0) - gap * 1000,
  );
  expect(Math.min(...lateBy)).toBeGreaterThanOrEqual(-250);
  expect(secondShortest(lateBy)).toBeLessThan(500);
  const [bad, ...good] = (await events()).map(
    ({ deliveries }) => deliveries[0],
  );
  expect(bad).toMatchObject({
    state: "stuck",
    triesLeft: 0,
    nextTryAt: null,
    finishedAt: bad?.tries[4]?.finishedAt,
  });
  expect(
    bad?.tries.map(({ outcome, replyCode }) => [outcome, replyCode]),
  ).toEqual(Array(5).fill(["failure", 429]));
  expect(await routeTo(app.url)).toMatchObject({
    state: "sending",
    pauseNumber: 0,
  });
  expect(good).toHaveLength(20);
  for (const delivery of good) {
    expect(delivery?.state).toBe("delivered");
    expect(delivery?.tries).toHaveLength(1);
  }
}, 25_000);

test("an answer after the 10-second wait is a failure and the request is cancelled", async () => {
  const app = apps.add();
  app.switch = "too slow";
  const { post, onlyDelivery } = await sendTo([app.url]);
  await runWorker({ secondsBetweenTries: [600, 600, 600, 600] });
  await post();
  await until(
    async () => (await onlyDelivery()).delivery.tries[0]?.outcome === "failure",
  );

  const { delivery } = await onlyDelivery();
  expect(delivery.tries).toMatchObject([
    { replyCode: null, replyText: null, reason: "no answer within 10 seconds" },
  ]);
  const [request] = app.requests;
  // The app would have answered after 15 seconds.
  const openFor = (request?.closedAt ?? Infinity) - (request?.at ?? 0);
  expect(openFor).toBeGreaterThan(9_500);
  expect(openFor).toBeLessThan(11_000);
}, 20_000);

test("a redirect is a failure and is not followed", async () => {
  const app = apps.add();
  const elsewhere = apps.add();
  app.answer = () => ({ status: 307, headers: { Location: elsewhere.url } });
  const { post, onlyDelivery } = await sendTo([app.url]);
  await runWorker({ secondsBetweenTries: [600, 600, 600, 600] });
  await post();
  await until(
    async () => (await onlyDelivery()).delivery.tries[0]?.outcome === "failure",
  );

  expect(elsewhere.requests).toHaveLength(0);
  expect((await onlyDelivery()).delivery.tries).toMatchObject([
    { replyCode: 307, reason: null },
  ]);
});

test("answers of 421 and 407 are each one request, recorded with their code and text", async () => {
  const [misdirected, proxy] = [apps.add(), apps.add()];
  misdirected.answer = () => ({ status: 421, body: "Wrong server" });
  proxy.answer = () => ({ status: 407, body: "Log in to the proxy" });
  const { post, events } = await sendTo([misdirected.url, proxy.url]);
  await runWorker({ secondsBetweenTries: [600, 600, 600, 600] });
  await post();
  const tries = async () =>
    (await events()).flatMap(({ deliveries }) =>
      deliveries.map((delivery) => delivery.tries[0]),
    );
  await until(async () =>
    (await tries()).every((one) => one?.outcome === "failure"),
  );

  expect([misdirected.requests.length, proxy.requests.length]).toEqual([1, 1]);
  expect(await tries()).toMatchObject([
    { replyCode: 421, reason: null, replyText: "Wrong server" },
    { replyCode: 407, reason: null, replyText: "Log in to the proxy" },
  ]);
});

test("apps that answer 101 and change the protocol get one request per try, and hold up nobody", async () => {
  const changing = Array.from({ length: 11 }, () => apps.add());
  for (const app of changing)
    app.answer = () => ({
      status: 101,
      headers: { Connection: "Upgrade", Upgrade: "websocket" },
    });
  const healthy = apps.add();
  const toChanging = await sendTo(changing.map(({ url }) => url));
  const toHealthy = await sendTo([healthy.url]);
  // Together they take all 33 places.
  for (let sent = 0; sent < 3; sent += 1) await toChanging.post();
  await runWorker({ secondsBetweenTries: [600, 600, 600, 600] });
  await until(() => changing.every(({ requests }) => requests.length === 3));
  await toHealthy.post();
  await toHealthy.finished(5_000);

  expect(healthy.requests).toHaveLength(1);
  const tries = (await toChanging.events()).flatMap(({ deliveries }) =>
    deliveries.flatMap((delivery) => delivery.tries),
  );
  expect(tries).toHaveLength(33);
  for (const one of tries)
    expect(one).toMatchObject({
      outcome: "failure",
      replyCode: null,
      reason:
        "the request ended without an answer, as with a WebSocket address",
    });
});

test("an app that cannot be reached is a failure with its reason in words", async () => {
  // The port of a server that has just closed.
  const closed = await playApps();
  const refused = closed.add().url;
  await closed.close();
  const hangingUp = createServer((socket) =>
    socket.once("data", () => socket.destroy()),
  ).listen(0, "127.0.0.1");
  await once(hangingUp, "listening");
  const address = hangingUp.address();
  const port =
    address !== null && typeof address === "object" ? address.port : 0;

  const { post, events } = await sendTo([
    refused,
    `http://127.0.0.1:${String(port)}/`,
    "http://no-such-host.invalid/",
    "http://replaced.invalid/",
  ]);
  // Such a URL cannot be saved any more, and one from before that must not break the worker.
  await prisma.app.updateMany({
    where: { url: "http://replaced.invalid/" },
    data: { url: "not a URL" },
  });
  await runWorker({ secondsBetweenTries: [600, 600, 600, 600] });
  await post();
  const tries = async () =>
    (await events()).flatMap(({ deliveries }) =>
      deliveries.flatMap((delivery) => delivery.tries),
    );
  await until(
    async () =>
      (await tries()).filter(({ outcome }) => outcome === "failure").length ===
      4,
  );
  hangingUp.close();

  const [event] = await events();
  expect(
    event?.deliveries.map((delivery) => delivery.tries[0]?.reason),
  ).toEqual([
    "the connection was refused",
    "the connection was closed before an answer",
    "the address was not found",
    "the request failed: Invalid URL",
  ]);
});

test("the first 2,000 characters of a reply are kept, and no more of it is waited for", async () => {
  const long = apps.add();
  long.answer = () => ({
    status: 200,
    body: "\u20b9".repeat(1_999) + "\u{1F600}" + "x".repeat(100_000),
    staysOpen: true,
  });
  const zero = apps.add();
  zero.answer = () => ({ status: 200, body: "a\0b" });
  const compressed = apps.add();
  compressed.answer = () => ({
    status: 200,
    headers: { "Content-Encoding": "gzip" },
    body: gzipSync("Thank you"),
  });
  const { post, events, finished } = await sendTo([
    long.url,
    zero.url,
    compressed.url,
  ]);
  await runWorker();
  await post();
  await finished();

  const [event] = await events();
  const [first, second, third] = event?.deliveries ?? [];
  expect(first?.tries[0]?.replyText).toBe("\u20b9".repeat(1_999) + "\u{1F600}");
  expect(first?.tries[0]).toMatchObject({ outcome: "success" });
  expect(second?.tries[0]?.replyText).toBe("a\uFFFDb");
  expect(third?.tries[0]?.replyText).toBe("Thank you");
  await until(() => long.open === 0);
});

test("a body that is not JSON, an event with no email and the same event twice are each passed on", async () => {
  const app = apps.add();
  const { post, finished } = await sendTo([app.url]);
  await runWorker();
  const bodies = [
    "not JSON",
    '{"id":"evt_2","type":"payout.paid"}',
    '{"id":"evt_2","type":"payout.paid"}',
    "",
  ];
  for (const body of bodies) await post(body);
  await finished();

  expect(app.requests.map(({ body }) => body.toString()).sort()).toEqual(
    [...bodies].sort(),
  );
  expect(new Set(app.requests.map(({ eventId }) => eventId)).size).toBe(4);
});

test("a worker killed before it saved the reply leaves the event to be sent again", async () => {
  const app = apps.add();
  app.switch = "too slow";
  const { post, onlyDelivery, finished } = await sendTo([app.url]);
  const first = await runWorker();
  await post();
  await until(() => app.requests.length === 1);
  await first.kill();
  app.switch = "working";
  await runWorker();
  await until(() => app.requests.length === 2, 30_000);
  await finished();

  const [before, after] = app.requests;
  expect(after?.eventId).toBe(before?.eventId);
  const waited = (after?.at ?? 0) - (before?.at ?? 0);
  console.log(`Sent again after ${String(waited)} ms`);
  expect(waited).toBeGreaterThanOrEqual(20_000 - CLOCK_SLACK_MS);
  expect(waited).toBeLessThan(25_000 + CLOCK_SLACK_MS);
  const { delivery } = await onlyDelivery();
  expect(delivery).toMatchObject({
    state: "delivered",
    triesLeft: 3,
    tries: [
      {
        outcome: "no_reply_recorded",
        finishedAt: null,
        replyCode: null,
        reason: "No reply recorded. Our worker restarted. Sent again.",
      },
      { outcome: "success" },
    ],
  });
}, 45_000);

test("a worker killed on the last try leaves the delivery Stuck", async () => {
  const app = apps.add();
  app.switch = "too slow";
  const { post, onlyDelivery, finished } = await sendTo([app.url]);
  const { event } = await post().then(onlyDelivery);
  await prisma.delivery.updateMany({
    where: { eventId: event.id },
    data: { triesLeft: 1 },
  });
  const first = await runWorker();
  await until(() => app.requests.length === 1);
  await first.kill();
  await runWorker();
  await until(
    async () => (await onlyDelivery()).delivery.state !== "waiting",
    30_000,
  );
  await finished();

  expect(app.requests).toHaveLength(1);
  expect((await onlyDelivery()).delivery).toMatchObject({
    state: "stuck",
    finishedAt: expect.any(Date) as Date,
    tries: [
      {
        outcome: "no_reply_recorded",
        reason: "No reply recorded. Our worker restarted.",
      },
    ],
  });
}, 45_000);

test("a reply that the database refuses at first is saved a moment later, and the event is not sent again", async () => {
  const app = apps.add();
  const { post, onlyDelivery, finished } = await sendTo([app.url]);
  await pool.query(`
    create function refuse() returns trigger language plpgsql as $$ begin raise 'refused by the test'; end $$;
    create trigger refuse before update on "Try" for each row execute function refuse()`);
  try {
    await runWorker();
    await post();
    await until(
      () => worker?.errors().includes("refused by the test") ?? false,
    );
  } finally {
    await pool.query("drop function refuse cascade");
  }
  await finished();

  expect(app.requests).toHaveLength(1);
  expect((await onlyDelivery()).delivery).toMatchObject({
    state: "delivered",
    tries: [{ outcome: "success" }],
  });
});

test("a try that the database refuses to start is started again without a rush", async () => {
  const app = apps.add();
  const { post, onlyDelivery, finished } = await sendTo([app.url]);
  await pool.query(`
    create function refuse() returns trigger language plpgsql as $$ begin raise 'refused by the test'; end $$;
    create trigger refuse before insert on "Try" for each row execute function refuse()`);
  try {
    await runWorker();
    await post();
    await sleep(3_000);
  } finally {
    await pool.query("drop function refuse cascade");
  }
  await finished();

  const refusals = worker?.errors().match(/A try was not started/g) ?? [];
  expect(refusals.length).toBeGreaterThanOrEqual(1);
  expect(refusals.length).toBeLessThanOrEqual(4);
  expect(app.requests).toHaveLength(1);
  expect((await onlyDelivery()).delivery).toMatchObject({
    state: "delivered",
    triesLeft: 4,
  });
});

test("a try whose start was saved without the worker hearing so is still sent, and none is used up", async () => {
  const app = apps.add();
  const { post, onlyDelivery, finished } = await sendTo([app.url]);
  await post();
  await prisma.delivery.updateMany({ data: { triesLeft: 1 } });
  const gate = await openGate(databaseUrl);
  gate.loseAnswerToCommitAfter('INSERT INTO "public"."Try"');
  const running = await runWorker({}, gate.url);
  await finished();
  expect(running.errors()).toContain("A try was not started");
  await running.stop();
  await gate.close();

  expect(app.requests).toHaveLength(1);
  expect((await onlyDelivery()).delivery).toMatchObject({
    state: "delivered",
    triesLeft: 0,
    tries: [{ outcome: "success" }],
  });
});

test("a reply is still saved when the database was away for longer than the 20 seconds of a job", async () => {
  const [app, lastTry] = [apps.add(), apps.add()];
  const { post, events, finished } = await sendTo([app.url, lastTry.url]);
  await post();
  await prisma.delivery.updateMany({
    where: { app: { url: lastTry.url } },
    data: { triesLeft: 1 },
  });
  // Refuses the saving for longer than the cut, so that pg-boss gives the jobs out again before the replies are saved.
  await pool.query(`
    create function refuse() returns trigger language plpgsql as $$ begin raise 'refused by the test'; end $$;
    create trigger refuse before update on "Try" for each row when (new.outcome = 'success') execute function refuse()`);
  const gate = await openGate(databaseUrl);
  const answer = { status: 200, afterMs: 500 };
  app.answer = lastTry.answer = () => answer;
  const running = await runWorker({}, gate.url);
  try {
    await until(() => app.open + lastTry.open === 2);
    gate.shut();
    await sleep(21_000);
    gate.open();
    await until(async () => {
      const { rows } = await pool.query(
        "select id from pgboss.job where state = 'active' and retry_count > 0",
      );
      return rows.length === 2;
    });
    await sleep(500);
  } finally {
    await pool.query("drop function refuse cascade");
  }
  await finished();
  await until(async () => (await openJobs()).length === 0);
  await running.stop();
  await gate.close();

  expect([app.requests.length, lastTry.requests.length]).toEqual([1, 1]);
  const [event] = await events();
  for (const delivery of event?.deliveries ?? [])
    expect(delivery).toMatchObject({
      state: "delivered",
      tries: [{ outcome: "success", replyCode: 200 }],
    });
}, 60_000);

test("a reply is saved although the connection that was saving it went silent", async () => {
  const app = apps.add();
  const { post, onlyDelivery, finished } = await sendTo([app.url]);
  const gate = await openGate(databaseUrl);
  // By now the start is saved. What is sent next about the delivery comes after the try's row was locked.
  app.answer = () => {
    gate.silenceNextThatSends('"Delivery"');
    return undefined;
  };
  const running = await runWorker({}, gate.url);
  await post();
  await until(async () => {
    const { rows } = await pool.query(
      "select 1 from pg_stat_activity where datname = current_database() and state = 'idle in transaction'",
    );
    return rows.length === 1;
  });
  await until(
    async () => (await onlyDelivery()).delivery.state === "delivered",
    25_000,
  );
  await finished();
  await running.stop();
  await gate.close();

  expect(app.requests).toHaveLength(1);
}, 45_000);

test("a stop signal right after a long time without the database still saves the reply", async () => {
  const app = apps.add();
  const { post, onlyDelivery } = await sendTo([app.url]);
  const gate = await openGate(databaseUrl);
  app.answer = () => {
    gate.shut();
    return undefined;
  };
  const running = await runWorker({}, gate.url);
  await post();
  await until(() => app.requests.length === 1);
  await sleep(22_000);
  gate.open();
  running.signalStop();
  expect(await running.exited).toBe(0);
  await gate.close();

  expect((await onlyDelivery()).delivery).toMatchObject({
    state: "delivered",
    tries: [{ outcome: "success" }],
  });
  await runWorker();
  await until(async () => (await openJobs()).length === 0);
  expect(app.requests).toHaveLength(1);
}, 60_000);

test("events that waited 21 days for a stopped worker are all delivered", async () => {
  const app = apps.add();
  const { post, finished } = await sendTo([app.url]);
  for (let sent = 0; sent < 10; sent += 1) await post();
  await pool.query(`
    update pgboss.job set start_after = start_after - interval '21 days',
      created_on = created_on - interval '21 days', keep_until = keep_until - interval '21 days';
    update pgboss.queue set maintain_on = now() - interval '21 days'`);
  await runWorker();
  await finished();

  expect(app.requests).toHaveLength(10);
});

test("a job that the delivery does not expect sends nothing", async () => {
  const working = apps.add();
  const failing = apps.add();
  failing.switch = "failing";
  const { post, events } = await sendTo([working.url, failing.url]);
  await runWorker({ secondsBetweenTries: [600, 600, 600, 600] });
  await post();
  const triesOf = async () =>
    (await events())[0]?.deliveries.map(({ tries }) => tries[0]?.outcome);
  await expect.poll(triesOf).toEqual(["success", "failure"]);

  const [event] = await events();
  for (const { id } of event?.deliveries ?? [])
    await pool.query(
      "insert into pgboss.job (name, data) values ('deliveries', $1)",
      [{ deliveryId: id }],
    );
  // Only the failing app's next try, 10 minutes from now, is left.
  await until(async () => (await openJobs()).length === 1);

  expect(working.requests).toHaveLength(1);
  expect(failing.requests).toHaveLength(1);
  expect(await events()).toEqual([event]);
});

test("a password in an app's URL does not end up in the reason of a try", async () => {
  const app = apps.add();
  const { post, onlyDelivery } = await sendTo([app.url]);
  // Such a URL cannot be saved any more, and one from before that must not be shown.
  await prisma.app.updateMany({
    where: { url: app.url },
    data: { url: app.url.replace("http://", "http://riya:s3cret@") },
  });
  await runWorker({ secondsBetweenTries: [600, 600, 600, 600] });
  await post();
  await until(
    async () => (await onlyDelivery()).delivery.tries[0]?.outcome === "failure",
  );

  expect((await onlyDelivery()).delivery.tries[0]?.reason).toBe(
    "the app's URL has a user name or password in it, and those cannot be sent",
  );
  expect(worker?.errors()).not.toContain("s3cret");
});

test("a slow app with 100 events waiting does not hold up a healthy one", async () => {
  const slow = apps.add();
  slow.answer = () => ({ status: 200, afterMs: 300 });
  const healthy = apps.add();
  const toSlow = await sendTo([slow.url]);
  const toHealthy = await sendTo([healthy.url]);
  for (let batch = 0; batch < 10; batch += 1)
    await Promise.all(Array.from({ length: 10 }, () => toSlow.post()));
  await runWorker();
  await until(() => slow.requests.length > 0);
  for (let sent = 0; sent < 20; sent += 1) {
    await toHealthy.post();
    await sleep(100);
  }
  await toHealthy.finished();
  expect(slow.requests.length).toBeLessThan(90);
  const waits = (await toHealthy.events())
    .map(
      ({ receivedAt, deliveries }) =>
        (deliveries[0]?.tries[0]?.startedAt.getTime() ?? Infinity) -
        receivedAt.getTime(),
    )
    .toSorted((one, other) => one - other);
  console.log(`Healthy app, waits in ms: ${waits.join(" ")}`);
  // The slow app would hold up all of them, for 8 seconds or more. A pause of the machine makes a few late, and a signal
  // that pg-boss missed makes one late by up to 5 seconds.
  expect(waits[10]).toBeLessThan(500 + CLOCK_SLACK_MS);
  expect(waits.at(-1)).toBeLessThan(5_500 + CLOCK_SLACK_MS);

  await toSlow.finished();
  expect(slow.requests).toHaveLength(100);
  expect(slow.mostOpen).toBe(3);
}, 40_000);

test("never more than 33 sends are open in total, and 3 for each app", async () => {
  const slow = Array.from({ length: 12 }, () => apps.add());
  for (const app of slow) app.answer = () => ({ status: 200, afterMs: 1_000 });
  const { post, finished } = await sendTo(slow.map(({ url }) => url));
  await Promise.all(Array.from({ length: 9 }, () => post()));
  await runWorker();
  await finished();

  expect(slow.map(({ requests }) => requests.length)).toEqual(
    Array(12).fill(9),
  );
  expect(slow.map(({ mostOpen }) => mostOpen)).toEqual(Array(12).fill(3));
  expect(apps.total.mostOpen).toBe(33);
}, 30_000);

test("on a stop signal the open sends finish and the worker exits cleanly, also when the signal comes twice", async () => {
  const app = apps.add();
  app.answer = () => ({ status: 200, afterMs: 2_000, body: "OK" });
  const { post, events } = await sendTo([app.url]);
  const running = await runWorker();
  for (let sent = 0; sent < 5; sent += 1) await post();
  await until(() => app.open === 3);
  running.signalStop();
  await sleep(500);
  running.signalStop();

  expect(await running.exited).toBe(0);
  expect(running.errors()).toBe("");
  const states = (await events()).map(({ deliveries }) => deliveries[0]?.state);
  expect(states.filter((state) => state === "delivered")).toHaveLength(3);
  expect(states.filter((state) => state === "waiting")).toHaveLength(2);
  expect(app.requests).toHaveLength(3);
});
