import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  createPrisma,
  endSilentTransactions,
  openPool,
  schemasOf,
} from "database/client";
import { findEvent } from "database/event";
import { createReceiver } from "receiver/receive";
import { serve } from "receiver/serve";
import { expect, test } from "vitest";
import { checkNothingDisagrees } from "./check-nothing-disagrees.ts";
import { copyMigrations } from "./copy-migrations.ts";
import { playApps } from "./play-apps.ts";
import { inScratchSchemas } from "./scratch-schemas.ts";
import { startWorker } from "./start-worker.ts";

/**
 * The one test that goes to the real Supabase database, with the URLs in `.env`. It is run by hand:
 * `SUPABASE_RUN=1 pnpm vitest run tests/supabase.test.ts`. See `inScratchSchemas` for what it may touch.
 */
test.runIf(process.env.SUPABASE_RUN)(
  "events are saved through port 6543 and delivered through port 5432",
  async () => {
    if (!process.env.DIRECT_URL) process.loadEnvFile(".env");
    const { DATABASE_URL: pooled, DIRECT_URL: direct } = process.env;
    if (!pooled || !direct)
      throw new Error("A database URL is missing from .env");
    const { before, after } = await inScratchSchemas(
      { pooled, direct },
      async (scratch, pool) => {
        await showIdleLimit(scratch.direct);
        migrate(scratch.direct);
        await deliverThroughBothPorts(scratch.pooled, scratch.direct, pool);
      },
    );
    console.log("Schemas before:", before.join(", "));
    console.log("Schemas after: ", after.join(", "));
    expect(after).toEqual(before);
  },
  180_000,
);

/** The worker relies on this setting to end a transaction whose connection went silent. It has to stay on through the pooler. */
async function showIdleLimit(databaseUrl: string) {
  const likeTheWorker = openPool(databaseUrl, {
    max: 1,
    // eslint-disable-next-line @typescript-eslint/no-misused-promises -- The types say void, and pg-pool waits for it.
    onConnect: endSilentTransactions,
  });
  const { rows } = await likeTheWorker.query(
    "show idle_in_transaction_session_timeout",
  );
  await likeTheWorker.end();
  console.log("Limit for an idle open transaction:", rows);
  expect(rows).toEqual([{ idle_in_transaction_session_timeout: "10s" }]);
}

function migrate(databaseUrl: string) {
  const env = { ...process.env, DIRECT_URL: databaseUrl, DO_NOT_TRACK: "1" };
  const cwd = join(import.meta.dirname, "../database");
  const copy = copyMigrations(join(cwd, "prisma"));
  try {
    const prisma = join(cwd, "node_modules/prisma/build/index.js");
    execFileSync(
      process.execPath,
      [prisma, "migrate", "deploy", "--schema", join(copy, "schema.prisma")],
      { cwd, env, stdio: ["ignore", "ignore", "inherit"] },
    );
  } finally {
    rmSync(copy, { recursive: true });
  }
  execFileSync(process.execPath, ["create-queue.ts"], { cwd, env });
}

async function deliverThroughBothPorts(
  pooled: string,
  direct: string,
  pool: ReturnType<typeof openPool>,
) {
  const schemas = schemasOf(direct);
  const prisma = createPrisma(pool, schemas.tables);
  const apps = await playApps();
  const working = apps.add();
  const failing = apps.add();
  failing.switch = "failing";
  const { id: accountId, senders } = await prisma.account.create({
    data: {
      clerkUserId: "scratch",
      email: "riya@shop.in",
      hasRealInbox: false,
      senders: { create: { kind: "stripe", name: "Stripe", token: "scratch" } },
    },
    include: { senders: true },
  });
  for (const { url } of [working, failing]) {
    await prisma.app.create({
      data: {
        accountId,
        name: "An app",
        kind: "own_url",
        url,
        routes: { create: { senderId: senders[0]?.id ?? "" } },
      },
    });
  }

  const receiver = createReceiver(pooled);
  const served = await serve(receiver.fetch);
  const worker = await startWorker(direct, {
    secondsBetweenTries: [1, 1, 1, 1],
  });
  try {
    for (const body of ["one", "two", "three"]) {
      // Far from the database the first event can take longer than the 4.5 seconds, so send again as a sender would.
      await expect
        .poll(
          async () => {
            const started = Date.now();
            const { status } = await fetch(`${served.url}/stripe/scratch`, {
              method: "POST",
              body,
            });
            console.log(
              `"${body}" was answered ${String(status)} in ${String(Date.now() - started)} ms`,
            );
            return status;
          },
          { timeout: 30_000 },
        )
        .toBe(200);
    }
    await expect
      .poll(() => prisma.delivery.count({ where: { state: "waiting" } }), {
        timeout: 90_000,
        interval: 1_000,
      })
      .toBe(0);
  } finally {
    await worker.stop();
    await served.close();
    await receiver.close();
  }
  expect(worker.errors()).toBe("");
  await checkNothingDisagrees(prisma, pool, apps, schemas.queue);

  const saved = await prisma.event.findMany({ orderBy: { id: "asc" } });
  expect(saved).toHaveLength(3);
  for (const { id } of saved) {
    const event = await findEvent(prisma, accountId, id);
    expect(
      event?.deliveries.map(({ state, tries }) => [state, tries.length]),
    ).toEqual([
      ["delivered", 1],
      ["stuck", 5],
    ]);
    const [first] = event?.deliveries[0]?.tries ?? [];
    console.log(
      `Request started ${String((first?.startedAt.getTime() ?? 0) - (event?.receivedAt.getTime() ?? 0))} ms after the event arrived`,
    );
  }
  await prisma.$disconnect();
  await apps.close();
}
