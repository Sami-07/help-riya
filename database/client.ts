import { PrismaPg } from "@prisma/adapter-pg";
import type pg from "pg";
import { PrismaClient } from "./generated/client.ts";

export type { SenderKind } from "./generated/client.ts";

export function createPrisma(pool: pg.Pool) {
  return new PrismaClient({ adapter: new PrismaPg(pool) });
}

/** Encrypted and with the certificate checked. Only `sslmode=disable` in the URL turns that off, for a local database. */
export function connectionTo(connectionString: string) {
  const weakened = /[?&](sslmode=no-verify|uselibpqcompat=|ssl=)/.exec(
    connectionString,
  );
  if (weakened)
    throw new Error(
      `${String(weakened[1])} in the database URL turns off encryption or the certificate check`,
    );
  return { connectionString, ssl: true };
}
