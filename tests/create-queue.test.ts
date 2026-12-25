import { execFileSync } from "node:child_process";
import { join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import { createOwnDatabase } from "./own-database.ts";

test("a queue that was made with other settings gets the ones of today", async () => {
  const databaseUrl = await createOwnDatabase();
  const client = new pg.Client(databaseUrl);
  await client.connect();
  const settings = async () => {
    const { rows } = await client.query<Record<string, unknown>>(
      "select notify, expire_seconds, retry_limit, retention_seconds from pgboss.queue where name = 'deliveries'",
    );
    return rows;
  };
  const fresh = await settings();
  // pg-boss's defaults, which the first version of the script used.
  await client.query(
    "update pgboss.queue set notify = false, expire_seconds = 900, retry_limit = 2, retention_seconds = 1209600 where name = 'deliveries'",
  );
  execFileSync(process.execPath, ["create-queue.ts"], {
    cwd: join(import.meta.dirname, "../database"),
    env: { ...process.env, DIRECT_URL: databaseUrl },
  });

  const again = await settings();
  await client.end();
  expect(again).toEqual(fresh);
  expect(again).toMatchObject([{ notify: true, expire_seconds: 20 }]);
});
