import {
  cpSync,
  globSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Copies Prisma's folder for a run in a scratch schema. Tables without a schema in their name go to the scratch one, so
 * the copy must not name `public` anywhere: such a statement would change the real one.
 */
export function copyMigrations(prismaFolder: string) {
  const copy = mkdtempSync(join(tmpdir(), "catchup-migrations-"));
  try {
    cpSync(prismaFolder, copy, { recursive: true });
    for (const file of globSync("migrations/**/*.sql", { cwd: copy })) {
      const path = join(copy, file);
      // Prisma puts this line in the first migration itself.
      const sql = readFileSync(path, "utf8").replace(
        'CREATE SCHEMA IF NOT EXISTS "public";',
        "",
      );
      if (/public/i.test(sql))
        throw new Error(`Refused to run: ${file} names the schema public`);
      writeFileSync(path, sql);
    }
    return copy;
  } catch (error) {
    rmSync(copy, { recursive: true });
    throw error;
  }
}
