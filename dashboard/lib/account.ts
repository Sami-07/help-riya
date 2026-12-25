import { auth, currentUser } from "@clerk/nextjs/server";
import { attachDatabasePool } from "@vercel/functions";
import { findSendersAndApps, openAccount } from "database/account";
import { createPrisma, openPool, schemasOf } from "database/client";
import { cache } from "react";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is not set");

const pool = openPool(databaseUrl, {
  connectionTimeoutMillis: 5_000,
  query_timeout: 5_000,
});
attachDatabasePool(pool);
export const prisma = createPrisma(pool, schemasOf(databaseUrl).tables);

/** The account of whoever is signed in. A visitor who is not goes to sign-in. */
export const getAccount = cache(async () => {
  const { userId } = await auth.protect();
  return openAccount(prisma, userId, async () => {
    const email = (await currentUser())?.primaryEmailAddress?.emailAddress;
    if (!email) throw new Error("The login has no email address");
    return email;
  });
});

export const getSendersAndApps = cache(async () =>
  findSendersAndApps(prisma, (await getAccount()).id),
);
