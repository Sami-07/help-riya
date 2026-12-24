import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  interface ProvidedContext {
    databaseServer: string;
    migratedDatabase: string;
  }
}

const server = "postgresql://postgres:postgres@127.0.0.1:15432";

// Each run gets its own databases, so two runs at once do not see each other's rows.
export default async function createDatabase(project: TestProject) {
  const name = `catchup_test_${randomUUID().replaceAll("-", "")}`;
  await onServer(`create database ${name}`);
  execSync("pnpm --filter database run migrate", {
    env: {
      ...process.env,
      DIRECT_URL: `${server}/${name}?sslmode=disable`,
      DO_NOT_TRACK: "1",
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  project.provide("databaseServer", server);
  project.provide("migratedDatabase", name);
  return async () => {
    const { rows } = await onServer<{ datname: string }>(
      `select datname from pg_database where datname like '${name}%'`,
    );
    for (const { datname } of rows)
      await onServer(`drop database ${datname} with (force)`);
  };
}

async function onServer<Row extends pg.QueryResultRow>(sql: string) {
  const client = new pg.Client(`${server}/postgres`);
  await client.connect();
  try {
    return await client.query<Row>(sql);
  } finally {
    await client.end();
  }
}
