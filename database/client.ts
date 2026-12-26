import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { PrismaClient } from "./generated/client.ts";

export type {
  DeliveryState,
  Event,
  MessageKind,
  Outage,
  Prisma,
  Route,
  SenderKind,
  TestAppSwitch,
  TryKind,
} from "./generated/client.ts";
export { SampleEvent } from "./generated/client.ts";

export function createPrisma(pool: pg.Pool, schema = "public") {
  return new PrismaClient({
    adapter: new PrismaPg(pool, { schema }),
    // With Prisma's own 2 seconds a save fails while the saves before it wait for a lock.
    transactionOptions: { maxWait: 5_000 },
  });
}

/** Where our tables and pg-boss's are. `schema=` in the URL moves both, as it does for Prisma's command line. */
export function schemasOf(connectionString: string) {
  const url = URL.parse(connectionString);
  // `new URL` would throw an error that holds the whole text, with the password.
  if (!url) throw new Error("The database URL is not a valid URL");
  const schema = url.searchParams.get("schema");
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

/**
 * For `onConnect` of a pool. A connection that goes silent in the middle of a save would keep its rows locked, and the
 * save could not be repeated. Supabase's pooler ignores this setting when it is sent with the connection itself.
 */
export async function endSilentTransactions(client: pg.ClientBase) {
  await client.query("set idle_in_transaction_session_timeout = '10s'");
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
