import { setTimeout as sleep } from "node:timers/promises";
import type { createPrisma } from "database/client";
import { findEvents } from "database/events";
import { expect, test, vi } from "vitest";
import { databaseUrl, pool, sendTo, until } from "./event-path.ts";

vi.stubEnv("DATABASE_URL", databaseUrl);
// Not a plain import: the dashboard reads the setting above when it is loaded.
const { prisma } = await vi.importActual<{
  prisma: ReturnType<typeof createPrisma>;
}>("../dashboard/lib/account.ts");

test("however many pages one copy of the dashboard reads at once, it takes 4 connections for them, and none is lost", async () => {
  const { accountId, post } = await sendTo([]);
  await post();
  const slow = await pool.connect();
  const reading = async () => {
    // Not on `slow`: inside a transaction Postgres repeats its first answer.
    const { rowCount } = await pool.query(
      `select from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
    );
    return rowCount ?? 0;
  };
  // Whoever reads events has to wait for this one.
  await slow.query('begin; lock table "Event" in access exclusive mode');
  const answers = Promise.allSettled(
    Array.from({ length: 10 }, () => findEvents(prisma, accountId, {}, 50)),
  );
  try {
    await until(async () => (await reading()) >= 4);
    await sleep(1_000);
    expect(await reading()).toBe(4);
  } finally {
    await slow.query("rollback");
    slow.release();
    await answers;
  }
  for (const answer of await answers)
    expect(answer).toMatchObject({ status: "fulfilled", value: { count: 1 } });
});
