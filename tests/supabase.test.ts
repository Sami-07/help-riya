import { endSilentTransactions, openPool } from "database/client";
import { expect, test } from "vitest";
import { deliverThroughBothPorts, migrate } from "./through-both-ports.ts";
import { inScratchSchemas } from "./scratch-schemas.ts";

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
