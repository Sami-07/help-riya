import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  interface ProvidedContext {
    databaseUrl: string;
  }
}

const server = "postgresql://postgres:postgres@127.0.0.1:15432";

// Each run gets its own database, so two runs at once do not see each other's rows.
export default async function createDatabase(project: TestProject) {
  const name = `catchup_test_${randomUUID().replaceAll("-", "")}`;
  await onServer(`create database ${name}`);
  const databaseUrl = `${server}/${name}?sslmode=disable`;
  execSync("pnpm --filter database run migrate", {
    env: { ...process.env, DIRECT_URL: databaseUrl, DO_NOT_TRACK: "1" },
    stdio: ["ignore", "ignore", "inherit"],
  });
  project.provide("databaseUrl", databaseUrl);
  return () => onServer(`drop database ${name} with (force)`);
}

async function onServer(sql: string) {
  const client = new pg.Client(`${server}/postgres`);
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}
