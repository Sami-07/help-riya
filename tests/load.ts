import { type ChildProcess, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { Agent, createServer, request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import {
  addApp,
  addSender,
  createAccount,
  receivingUrl,
} from "database/account";
import { createPrisma, openPool } from "database/client";
import { sampleEvents } from "database/sample-events";
import { serve } from "receiver/serve";
import { createMigratedDatabase } from "./create-database.ts";
import { startWorker } from "./start-worker.ts";

const RATES = [100, 200, 250, 500, 1_000];
const SEND_SECONDS = 10;
const DELIVERED_WITHIN_MS = 5 * 60 * 1_000;
const SETUPS = [
  { receivers: 1, apps: 1, appAnswersAfterMs: 0 },
  { receivers: 1, apps: 1, appAnswersAfterMs: 200 },
  // One app gets at most 3 requests at once, so it takes 11 to fill all 33 places.
  { receivers: 1, apps: 11, appAnswersAfterMs: 200 },
  // Tells the limit of one receiver from the limit of Postgres.
  { receivers: 2, apps: 11, appAnswersAfterMs: 200 },
];

type Setup = (typeof SETUPS)[number];
type Reply = { result: string; ms: number };

const [, , role, appAnswersAfterMs] = process.argv;
if (role === "receiver") await runReceiver();
else if (role === "sink") await runSink(Number(appAnswersAfterMs));
else await runAll();

async function runReceiver() {
  const { default: receiver } = await import("receiver/server");
  const { url } = await serve(receiver.fetch);
  tellParent(url);
}

/** Plays every app: answers 200 to whatever comes in. */
async function runSink(afterMs: number) {
  const server = createServer((incoming, outgoing) => {
    incoming.resume();
    incoming.on("end", () => {
      if (afterMs === 0) outgoing.end("OK");
      else setTimeout(() => outgoing.end("OK"), afterMs);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("The server has no port");
  tellParent(`http://127.0.0.1:${String(address.port)}`);
}

function tellParent(url: string) {
  process.on("disconnect", () => process.exit());
  process.send?.(url);
}

async function runAll() {
  const rows = [];
  for (const setup of SETUPS)
    for (const rate of RATES) {
      const row = await measure(setup, rate);
      console.table([row]);
      rows.push(row);
    }
  console.log("\nAll runs. Times are in milliseconds unless a name says s.");
  console.table(rows);
}

/** One rate against one setup, with a new database and new processes, so that no run is slowed by the one before. */
async function measure(setup: Setup, rate: number) {
  const database = await createMigratedDatabase();
  const pool = openPool(database.url, {});
  const prisma = createPrisma(pool);
  const children: ChildProcess[] = [];
  let worker: Awaited<ReturnType<typeof startWorker>> | undefined;
  try {
    const start = async (args: string[]) => {
      const child = fork(import.meta.filename, args, {
        env: { ...process.env, DATABASE_URL: database.url },
        stdio: ["ignore", "inherit", "pipe", "ipc"],
      });
      children.push(child);
      let errors = "";
      child.stderr?.on("data", (data: Buffer) => (errors += data.toString()));
      const [url] = await Promise.race([
        once(child, "message") as Promise<unknown[]>,
        once(child, "exit").then(() => {
          throw new Error(`The ${String(args[0])} did not start: ${errors}`);
        }),
      ]);
      return { url: String(url), errors: () => errors };
    };
    const sink = await start(["sink", String(setup.appAnswersAfterMs)]);
    const receivers = await Promise.all(
      Array.from({ length: setup.receivers }, () => start(["receiver"])),
    );
    process.env.SEND_TO_PRIVATE_ADDRESSES = "true";
    worker = await startWorker(database.url);

    const { id: accountId } = await createAccount(prisma, {
      clerkUserId: `user_${randomUUID()}`,
      email: "riya@shop.in",
      hasRealInbox: false,
    });
    const senderIds: string[] = [];
    const appIds: string[] = [];
    const urls: string[] = [];
    for (let number = 1; number <= setup.apps; number += 1) {
      const name = `Shop ${String(number)}`;
      const sender = await addSender(
        prisma,
        { accountId, kind: "stripe", name },
        appIds,
      );
      const url = `${sink.url}/app-${String(number)}`;
      const app = await addApp(prisma, { accountId, name, url }, senderIds);
      senderIds.push(sender.id);
      appIds.push(app.id);
      const receiver = receivers[number % receivers.length];
      urls.push(receivingUrl(receiver?.url ?? "", sender));
    }

    const { replies, sentPerSecond, lastSentAt } = await sendSteadily(
      urls,
      rate,
    );
    while (
      (await prisma.delivery.count({ where: { state: "waiting" } })) > 0 &&
      Date.now() < lastSentAt + DELIVERED_WITHIN_MS
    )
      await sleep(500);

    const saved = await prisma.event.count();
    const delivered = await prisma.delivery.count({
      where: { state: "delivered" },
    });
    const notDelivered = await prisma.delivery.count({
      where: { state: { not: "delivered" } },
    });
    const tries = await prisma.try.count();
    const afterLastSend = await prisma.delivery.aggregate({
      where: { state: "delivered", finishedAt: { gt: new Date(lastSentAt) } },
      _count: true,
      _max: { finishedAt: true },
    });
    const drainSeconds =
      (Number(afterLastSend._max.finishedAt ?? lastSentAt) - lastSentAt) /
      1_000;

    const { "200": accepted = 0, ...refusedOrFailed } = count(
      replies.map(({ result }) => result),
    );
    if (accepted !== saved || saved !== delivered || delivered !== tries)
      console.error(
        `!!! NOT EQUAL: ${String(accepted)} accepted, ${String(saved)} saved, ${String(delivered)} delivered, ${String(tries)} tries`,
      );
    const errors = [...receivers, worker].map((one) => one.errors()).join("\n");
    if (errors.trim())
      console.error(
        "Errors:",
        count(
          errors
            .split("\n")
            .filter((line) => /^\S.*(error|failed|not|again|lost)/i.test(line)),
        ),
      );

    const times = replies.map(({ ms }) => ms).toSorted((a, b) => a - b);
    const percentile = (part: number) =>
      Math.round(times[Math.ceil(times.length * part) - 1] ?? 0);
    return {
      receivers: setup.receivers,
      apps: setup.apps,
      "app answers after": setup.appAnswersAfterMs,
      rate,
      "sent/s": Math.round(sentPerSecond),
      sent: replies.length,
      accepted,
      "refused or failed": JSON.stringify(refusedOrFailed),
      p50: percentile(0.5),
      p95: percentile(0.95),
      p99: percentile(0.99),
      max: percentile(1),
      saved,
      delivered,
      "not delivered": notDelivered,
      "drain s": Number(drainSeconds.toFixed(1)),
      "drained/s":
        drainSeconds < 1
          ? "-"
          : Math.round(afterLastSend._count / drainSeconds),
    };
  } finally {
    await worker?.kill();
    for (const child of children)
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await once(child, "exit");
      }
    await prisma.$disconnect();
    await pool.end();
    await database.drop();
  }
}

/** Keeps to the clock: a slow answer does not hold back the next event. */
async function sendSteadily(urls: string[], rate: number) {
  const agent = new Agent({ keepAlive: true });
  const total = rate * SEND_SECONDS;
  const sending: Promise<Reply>[] = [];
  const startedAt = performance.now();
  while (sending.length < total) {
    const due = ((performance.now() - startedAt) / 1_000) * rate;
    while (sending.length < Math.min(due, total))
      sending.push(
        post(agent, urls[sending.length % urls.length] ?? "", sending.length),
      );
    await sleep(1);
  }
  const lastSentAt = Date.now();
  const sentPerSecond = (total * 1_000) / (performance.now() - startedAt);
  const replies = await Promise.all(sending);
  agent.destroy();
  return { replies, sentPerSecond, lastSentAt };
}

function post(agent: Agent, url: string, turn: number) {
  const { headers, body } = sampleEvents.payment_succeeded.write(turn);
  const startedAt = performance.now();
  return new Promise<Reply>((resolve) => {
    const end = (result: string) => {
      resolve({ result, ms: performance.now() - startedAt });
    };
    const sending = request(url, {
      method: "POST",
      agent,
      headers: { "Content-Type": "application/json", ...headers },
      signal: AbortSignal.timeout(30_000),
    });
    sending.on("response", (reply) => {
      reply.resume();
      reply.on("end", () => {
        end(String(reply.statusCode));
      });
      reply.on("error", (error) => {
        end(error.message);
      });
    });
    sending.on("error", (error: NodeJS.ErrnoException) => {
      end(error.code ?? error.message);
    });
    sending.end(JSON.stringify(body));
  });
}

function count(names: string[]) {
  const counts: Record<string, number> = {};
  for (const name of names) counts[name] = (counts[name] ?? 0) + 1;
  return counts;
}
