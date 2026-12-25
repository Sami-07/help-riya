import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { findUrlProblem } from "database/app-url";
import {
  connectionTo,
  createPrisma,
  endSilentTransactions,
  openPool,
  schemasOf,
} from "database/client";
import {
  DELIVERY_QUEUE,
  MESSAGE_QUEUE,
  type DeliveryJob,
  type RouteJob,
} from "database/queue";
import { rules } from "database/rules";
import { PgBoss } from "pg-boss";
import { deliver, underWay } from "./deliver.ts";
import { fileTexts } from "./file-texts.ts";
import { lookForMessages } from "./messages.ts";

const LOOK_FOR_DEAD_JOBS_EVERY_MS = 5_000;
const LAST_SAVES_MS = 8_000;

const connectionString = process.env.DIRECT_URL;
if (!connectionString) throw new Error("DIRECT_URL is not set");
const schemas = schemasOf(connectionString);
for (const name of ["RESEND_API_KEY", "DASHBOARD_URL"])
  if (!process.env[name]) throw new Error(`${name} is not set`);
// Node puts the whole key into the error of each request when it cannot be a header.
if (/\s/.test(process.env.RESEND_API_KEY ?? ""))
  throw new Error("RESEND_API_KEY has a space in it");
if (findUrlProblem(process.env.DASHBOARD_URL ?? ""))
  throw new Error("DASHBOARD_URL is not a full address, with https://");

// With the one connection for the signal these are 11 of the 15 that Supabase's session pooler allows.
const pool = openPool(connectionString, {
  max: 6,
  connectionTimeoutMillis: 5_000,
  query_timeout: 5_000,
  // eslint-disable-next-line @typescript-eslint/no-misused-promises -- The types say void, and pg-pool waits for it.
  onConnect: async (client) => {
    await endSilentTransactions(client);
    // Prisma names the schema in its own queries, and not in the ones we write.
    await client.query(
      `set search_path to ${client.escapeIdentifier(schemas.tables)}`,
    );
  },
});
const prisma = createPrisma(pool, schemas.tables);
const bossPool = {
  ...connectionTo(connectionString),
  max: 4,
  // Without it a connection that went silent would hold its place for ever.
  query_timeout: 30_000,
};
const boss = new PgBoss({
  ...bossPool,
  schema: schemas.queue,
  migrate: false,
  schedule: true,
  // How soon a new worker takes the schedule over from the one before.
  cronMonitorIntervalSeconds: rules.secondsBetweenLooksForMessages,
  maintenanceIntervalSeconds: 10 * 60,
  registerInstance: false,
  useListenNotify: true,
  supervise: false,
  monitorIntervalSeconds: 1,
});
boss.on("error", (error) => {
  console.error("pg-boss failed:", error);
});
boss.on("warning", (warning) => {
  console.error("pg-boss warns:", warning.message);
});

// Node gives each address of an app only 250 ms to connect, which is too little for an app far away.
setDefaultAutoSelectFamilyAttemptTimeout(3_000);

await boss.start();
await boss.work<DeliveryJob | RouteJob>(
  DELIVERY_QUEUE,
  {
    localConcurrency: rules.openTriesInTotal,
    localGroupConcurrency: rules.openTriesPerApp,
    pollingIntervalSeconds: 1,
    notifyPollingIntervalSeconds: 5,
    // Look for the next job at once after each one, not after the rest of the interval.
    burstWhenBatchFull: true,
  },
  async ([job]) => {
    if (job) await deliver(prisma, boss, job);
  },
);
await boss.work(
  MESSAGE_QUEUE,
  { pollingIntervalSeconds: 1, notifyPollingIntervalSeconds: 5 },
  // The next look does what this one did not.
  async () => {
    await lookForMessages(prisma).catch((error: unknown) => {
      console.error("The look for due messages failed:", error);
    });
    await clearOldQuestions().catch((error: unknown) => {
      console.error("The old re-send questions were not cleared:", error);
    });
  },
);
await boss.schedule(
  MESSAGE_QUEUE,
  `*/${String(rules.secondsBetweenLooksForMessages)} * * * * *`,
  null,
  { precision: "second" },
);

const stopping = new AbortController();
// Railway may send the signal a second time while the open sends finish.
process.on("SIGTERM", () => {
  if (stopping.signal.aborted) return;
  stopping.abort();
  void stop();
});
void fileTexts(prisma, pool, stopping.signal);
console.log("The worker is running");

// pg-boss gives no signal when it takes a dead worker's job back, so its own timer would leave the job waiting
// for the next backup look, up to 5 seconds more.
while (!stopping.signal.aborted) {
  try {
    for (const queue of [DELIVERY_QUEUE, MESSAGE_QUEUE])
      await boss.supervise(queue);
    for (const { id } of boss.getWipData()) boss.notifyWorker(id);
  } catch (error) {
    console.error("The look for dead jobs failed:", error);
  }
  await sleep(LOOK_FOR_DEAD_JOBS_EVERY_MS, undefined, { ref: false });
}

/** The dashboard forgets a re-send that was cancelled. This is for the rest, such as a page that was closed. */
async function clearOldQuestions() {
  const age = rules.resendQuestionClearedAfterSeconds * 1000;
  await prisma.resendQuestion.deleteMany({
    where: { askedAt: { lt: new Date(Date.now() - age) } },
  });
}

async function stop() {
  await boss.stop();
  // pg-boss does not wait for a send that took longer than its 20 seconds, and that one may still hold a reply.
  await Promise.race([Promise.all(underWay.values()), sleep(LAST_SAVES_MS)]);
  await prisma.$disconnect();
  await pool.end();
  console.log("The worker has stopped");
  process.exit();
}
