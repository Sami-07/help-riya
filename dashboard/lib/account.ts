import { auth, currentUser } from "@clerk/nextjs/server";
import { attachDatabasePool } from "@vercel/functions";
import { findSendersAndApps, openAccount } from "database/account";
import { createPrisma, openPool, schemasOf } from "database/client";
import type { EventFilters } from "database/events";
import { openQueue } from "database/open-queue";
import { cache } from "react";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is not set");

const limits = { connectionTimeoutMillis: 5_000, query_timeout: 5_000 };
const schemas = schemasOf(databaseUrl);
// Few: each copy on Vercel opens its own, and Supabase's pooler has 15 for dashboard, receiver and test app together.
const pool = openPool(databaseUrl, {
  ...limits,
  max: 4,
  // A large account's page can take all of them twice in a row, up to `query_timeout` each time.
  connectionTimeoutMillis: 10_000,
});
attachDatabasePool(pool);
export const prisma = createPrisma(pool, schemas.tables);
// Saves have connections of their own, so that none waits for pages that are being read.
const savePool = openPool(databaseUrl, { ...limits, max: 2 });
attachDatabasePool(savePool);
export const savePrisma = createPrisma(savePool, schemas.tables);
// Few: these come out of the same 15, and slow searches must leave some for saving events.
const searchPool = openPool(databaseUrl, {
  max: 4,
  connectionTimeoutMillis: 10_000,
  query_timeout: 10_000,
});
attachDatabasePool(searchPool);
const searchPrisma = createPrisma(searchPool, schemas.tables);
/** What reads the events of these filters. A search may take longer than anything else. */
export const prismaFor = ({ search }: EventFilters) =>
  search === undefined ? prisma : searchPrisma;
// pg-boss may look a queue up while each connection of the other pool is held by a save that waits for the answer.
const queuePool = openPool(databaseUrl, { ...limits, max: 1 });
attachDatabasePool(queuePool);
export const queue = openQueue(queuePool, schemas.queue);

/** The account of whoever is signed in. A visitor who is not goes to sign-in. */
export const getAccount = cache(async () => {
  const { userId } = await auth.protect();
  // Every save asks for the account first.
  return openAccount(savePrisma, userId, async () => {
    const email = (await currentUser())?.primaryEmailAddress?.emailAddress;
    if (!email) throw new Error("The login has no email address");
    return email;
  });
});

export const getSendersAndApps = cache(async () =>
  findSendersAndApps(prisma, (await getAccount()).id),
);
