import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPrisma, openPool, schemasOf } from "database/client";
import { findEvent } from "database/event";
import { createReceiver } from "receiver/receive";
import { serve } from "receiver/serve";
import { expect, test } from "vitest";
import { checkNothingDisagrees } from "./check-nothing-disagrees.ts";
import { playApps } from "./play-apps.ts";
import { startWorker } from "./start-worker.ts";

/**
 * The one test that goes to the real Supabase database, with the URLs in `.env`. It is run by hand:
 * `SUPABASE_RUN=1 pnpm vitest run tests/supabase.test.ts`. It works in two schemas of its own and drops them.
 */
test.runIf(process.env.SUPABASE_RUN)(
  "events are saved through port 6543 and delivered through port 5432",
  async () => {
    if (!process.env.DIRECT_URL) process.loadEnvFile(".env");
    const scratch = `scratch_${randomBytes(4).toString("hex")}`;
    const pooled = inSchema(process.env.DATABASE_URL, scratch);
    const direct = inSchema(process.env.DIRECT_URL, scratch);
    const schemas = schemasOf(direct);
    const pool = openPool(direct, { max: 2 });
    const listSchemas = async () => {
      const { rows } = await pool.query<{ nspname: string }>(
        "select nspname from pg_namespace where nspname !~ '^pg_(toast_)?temp_' order by nspname",
      );
      return rows.map(({ nspname }) => nspname);
    };
    const before = await listSchemas();
    console.log("Schemas before:", before.join(", "));

    try {
      migrate(direct);
      expect(await listSchemas()).toEqual(
        [...before, schemas.tables, schemas.queue].sort(),
      );
      await deliverThroughBothPorts(pooled, direct, pool);
    } finally {
      await pool.query(`drop schema if exists ${schemas.tables} cascade`);
      await pool.query(`drop schema if exists ${schemas.queue} cascade`);
      const after = await listSchemas();
      console.log("Schemas after:", after.join(", "));
      await pool.end();
      expect(after).toEqual(before);
    }
  },
  180_000,
);

function inSchema(databaseUrl: string | undefined, schema: string) {
  if (!databaseUrl) throw new Error("A database URL is missing from .env");
  return `${databaseUrl}&schema=${schema}`;
}

function migrate(databaseUrl: string) {
  const env = { ...process.env, DIRECT_URL: databaseUrl, DO_NOT_TRACK: "1" };
  const cwd = join(import.meta.dirname, "../database");
  // The first migration names the schema `public`, which this run must stay out of.
  const copy = mkdtempSync(join(tmpdir(), "catchup-migrations-"));
  try {
    cpSync(join(cwd, "prisma"), copy, { recursive: true });
    const first = join(
      copy,
      "migrations/20261225000000_first_tables/migration.sql",
    );
    const sql = readFileSync(first, "utf8");
    writeFileSync(
      first,
      sql.replace('CREATE SCHEMA IF NOT EXISTS "public";', ""),
    );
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
