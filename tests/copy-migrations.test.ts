import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { copyMigrations } from "./copy-migrations.ts";

const ours = join(import.meta.dirname, "../database/prisma");

test("today's migrations can be run in a scratch schema", () => {
  const copy = copyMigrations(ours);
  rmSync(copy, { recursive: true });
});

test.each([
  'ALTER TABLE "public"."Event" ENABLE ROW LEVEL SECURITY;',
  'alter table PUBLIC."Event" enable row level security;',
  "SET search_path = public;",
])("a run in a scratch schema is refused when a migration says %s", (sql) => {
  const folder = mkdtempSync(join(tmpdir(), "catchup-test-"));
  try {
    cpSync(ours, folder, { recursive: true });
    mkdirSync(join(folder, "migrations/20270101000000_later"));
    writeFileSync(
      join(folder, "migrations/20270101000000_later/migration.sql"),
      sql,
    );
    expect(() => copyMigrations(folder)).toThrow("names the schema public");
  } finally {
    rmSync(folder, { recursive: true });
  }
});
