import { randomUUID } from "node:crypto";
import pg from "pg";
import { inject } from "vitest";

/** A migrated database for one test file, so that a worker never sends what another file saved. */
export async function createOwnDatabase() {
  const migrated = inject("migratedDatabase");
  const name = `${migrated}_${randomUUID().slice(0, 8)}`;
  const client = new pg.Client(`${inject("databaseServer")}/postgres`);
  await client.connect();
  await client.query(`create database ${name} template ${migrated}`);
  await client.end();
  return `${inject("databaseServer")}/${name}?sslmode=disable`;
}
