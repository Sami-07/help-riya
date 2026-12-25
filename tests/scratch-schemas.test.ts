import { schemasOf } from "database/client";
import pg from "pg";
import { expect, test } from "vitest";
import { createOwnDatabase } from "./own-database.ts";
import { inScratchSchemas, listSchemas } from "./scratch-schemas.ts";
import { deliverThroughBothPorts, migrate } from "./through-both-ports.ts";

// The run against Supabase must never touch a schema that is not its own. This shows it on the local Postgres.
test.each([
  "schema=public",
  "schema=public&schema=pgboss",
  "schema=",
  "application_name=x",
])(
  "a run with %s in the URL works in its own schemas and drops only those",
  async (extra) => {
    const databaseUrl = await createOwnDatabase();
    const url = `${databaseUrl}&${extra}`;
    const used: string[] = [];
    const inside: string[][] = [];
    const run = inScratchSchemas(
      { pooled: url, direct: url },
      async (scratch, pool) => {
        for (const one of [scratch.pooled, scratch.direct])
          used.push(...Object.values(schemasOf(one)));
        inside.push(await listSchemas(pool));
        throw new Error("the run failed half-way");
      },
    );
    await expect(run).rejects.toThrow("the run failed half-way");

    const name = used[0] ?? "";
    expect(name).toMatch(/^scratch_[0-9a-f]{8}$/);
    expect(used).toEqual([name, `${name}_pgboss`, name, `${name}_pgboss`]);
    expect(inside[0]).toEqual(
      expect.arrayContaining(["pgboss", "public", name, `${name}_pgboss`]),
    );
    const client = new pg.Client(databaseUrl);
    await client.connect();
    const { rows } = await client.query(
      `select schemaname, count(*)::int > 0 as has_tables from pg_tables where schemaname !~ '^(pg_|information)' group by 1 order by 1`,
    );
    const { rows: left } = await client.query(
      "select nspname from pg_namespace where nspname like 'scratch%'",
    );
    await client.end();
    expect(rows).toEqual([
      { schemaname: "pgboss", has_tables: true },
      { schemaname: "public", has_tables: true },
    ]);
    expect(left).toEqual([]);
  },
);

test("the receiver and the worker keep to the schema that the URL names, also for a pause and a recovery", async () => {
  const url = await createOwnDatabase();
  await inScratchSchemas(
    { pooled: url, direct: url },
    async (scratch, pool) => {
      migrate(scratch.direct);
      await deliverThroughBothPorts(scratch.pooled, scratch.direct, pool);
    },
  );
}, 60_000);
