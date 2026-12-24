import { PrismaPg } from "@prisma/adapter-pg";
import type pg from "pg";
import { PrismaClient } from "./generated/client.ts";

export type { SenderKind } from "./generated/client.ts";

export function createPrisma(pool: pg.Pool) {
  return new PrismaClient({ adapter: new PrismaPg(pool) });
}

/** Encrypted and with the certificate checked, unless the URL itself says `sslmode=disable`. */
export function connectionTo(connectionString: string) {
  return { connectionString, ssl: true };
}
