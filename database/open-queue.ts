import type pg from "pg";
import { PgBoss } from "pg-boss";

/** For a program that only gives the worker jobs. Call `start` before each use, which does nothing when it has started. */
export function openQueue(pool: pg.Pool, schema: string) {
  const boss = new PgBoss({
    db: { executeSql: (text, values) => pool.query(text, values) },
    schema,
    migrate: false,
    supervise: false,
    schedule: false,
    registerInstance: false,
  });
  boss.on("error", (error) => {
    console.error("pg-boss failed:", error);
  });
  return boss;
}
