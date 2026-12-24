import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { PrismaClient } from "./generated/client.ts";

export type { Event, SenderKind } from "./generated/client.ts";

export function createPrisma(pool: pg.Pool, schema = "public") {
  return new PrismaClient({ adapter: new PrismaPg(pool, { schema }) });
}

/** Where our tables and pg-boss's are. `schema=` in the URL moves both, as it does for Prisma's command line. */
export function schemasOf(connectionString: string) {
  const schema = new URL(connectionString).searchParams.get("schema");
  return schema
    ? { tables: schema, queue: `${schema}_pgboss` }
    : { tables: "public", queue: "pgboss" };
}

/** Opens connections that end by themselves when they are lost, or come back in the middle of a transaction. */
export function openPool(connectionString: string, config: pg.PoolConfig) {
  const pool = new pg.Pool({ ...connectionTo(connectionString), ...config });
  pool.on("error", (error) => {
    console.error("A database connection was lost:", error);
  });
  // Prisma gives a connection back after a rollback that got no answer. The next save would commit the one still open on it.
  pool.on("release", (_error, client) => {
    if (client.getTransactionStatus() !== "I") void client.end();
  });
  return pool;
}

/** Encrypted and with the certificate checked. Only `sslmode=disable` in the URL turns that off, for a local database. */
export function connectionTo(connectionString: string) {
  const weakened = /[?&](sslmode=no-verify|uselibpqcompat=|ssl=)/.exec(
    connectionString,
  );
  if (weakened)
    throw new Error(
      `${String(weakened[1])} in the database URL turns off encryption or the certificate check`,
    );
  return { connectionString, ssl: true };
}
