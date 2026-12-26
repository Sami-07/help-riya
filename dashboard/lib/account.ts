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
  // An app with five senders asks at least 20 questions at once: the 20th waits for four rounds of `query_timeout`.
  connectionTimeoutMillis: 20_000,
});
attachDatabasePool(pool);
export const prisma = createPrisma(pool, schemas.tables);
// What an action or "Send" saves does not wait for pages. Only the question before a re-send does, to count the events.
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

async function openAccountWith(reader: typeof prisma) {
  const { userId } = await auth.protect();
  return openAccount(reader, userId, async () => {
    const email = (await currentUser())?.primaryEmailAddress?.emailAddress;
    if (!email) throw new Error("The login has no email address");
    return email;
  });
}

/** The account of whoever is signed in, for a page. A visitor who is not goes to sign-in. */
export const getAccount = cache(() => openAccountWith(prisma));
/** The same before a save, which must not wait for pages. */
export const getAccountToSave = () => openAccountWith(savePrisma);

export const getSendersAndApps = cache(async () =>
  findSendersAndApps(prisma, (await getAccount()).id),
);
