import { randomBytes } from "node:crypto";
import { openPool, schemasOf } from "database/client";

/**
 * Makes two new schemas, one for our tables and one for pg-boss, and drops them when `run` is over. It drops nothing
 * else: only a schema that this call has made itself is ever dropped, and making one that is already there fails.
 */
export async function inScratchSchemas(
  urls: { pooled: string; direct: string },
  run: (
    scratch: { pooled: string; direct: string },
    pool: ReturnType<typeof openPool>,
  ) => Promise<void>,
) {
  const name = `scratch_${randomBytes(4).toString("hex")}`;
  const scratch = {
    pooled: withSchema(urls.pooled, name),
    direct: withSchema(urls.direct, name),
  };
  // What the product's code will use, not what this function meant it to use.
  const schemas = [scratch.pooled, scratch.direct].flatMap((url) =>
    Object.values(schemasOf(url)),
  );
  const own = [name, `${name}_pgboss`];
  if (schemas.join() !== [...own, ...own].join())
    throw new Error(`Refused to run in ${schemas.join(", ")}`);

  const pool = openPool(scratch.direct, { max: 2 });
  const made: string[] = [];
  try {
    const before = await listSchemas(pool);
    try {
      for (const schema of own) {
        await pool.query(`create schema "${schema}"`);
        made.push(schema);
      }
      await run(scratch, pool);
    } finally {
      for (const schema of made)
        await pool.query(`drop schema "${schema}" cascade`);
    }
    return { before, after: await listSchemas(pool) };
  } finally {
    await pool.end();
  }
}

export async function listSchemas(pool: ReturnType<typeof openPool>) {
  const { rows } = await pool.query<{ nspname: string }>(
    "select nspname from pg_namespace where nspname !~ '^pg_(toast_)?temp_' order by nspname",
  );
  return rows.map(({ nspname }) => nspname);
}

function withSchema(databaseUrl: string, schema: string) {
  const url = new URL(databaseUrl);
  url.searchParams.set("schema", schema);
  return url.href;
}
