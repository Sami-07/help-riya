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
  const { name, drop } = await createMigratedDatabase();
  project.provide("databaseServer", server);
  project.provide("migratedDatabase", name);
  return drop;
}

export async function createMigratedDatabase() {
  const name = `catchup_test_${randomUUID().replaceAll("-", "")}`;
  await onServer(`create database ${name}`);
  const url = `${server}/${name}?sslmode=disable`;
  const drop = async () => {
    const { rows } = await onServer<{ datname: string }>(
      `select datname from pg_database where datname like '${name}%'`,
    );
    for (const { datname } of rows)
      await onServer(`drop database ${datname} with (force)`);
  };
  try {
    execSync("pnpm --filter database run migrate", {
      env: { ...process.env, DIRECT_URL: url, DO_NOT_TRACK: "1" },
      stdio: ["ignore", "ignore", "inherit"],
    });
  } catch (error) {
    await drop();
    throw error;
  }
  return { name, url, drop };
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
