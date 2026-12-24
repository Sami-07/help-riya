import { randomInt } from "node:crypto";
import type { Prisma, PrismaClient, SenderKind } from "./generated/client.ts";

const LETTERS_AND_DIGITS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

export function createAccount(
  prisma: PrismaClient,
  account: {
    clerkUserId: string;
    email: string;
    hasRealInbox: boolean;
    timeZone?: string;
  },
) {
  return prisma.account.create({ data: account });
}

export function addSender(
  prisma: PrismaClient,
  sender: { accountId: string; kind: SenderKind; name: string },
) {
  return prisma.$transaction(async (tx) => {
    await lockAccount(tx, sender.accountId);
    const apps = await tx.app.findMany({
      where: { accountId: sender.accountId },
      select: { id: true },
    });
    return tx.sender.create({
      data: {
        ...sender,
        token: createToken(),
        routes: { create: apps.map((app) => ({ appId: app.id })) },
      },
    });
  });
}

export function addApp(
  prisma: PrismaClient,
  app: { accountId: string; name: string; url: string },
) {
  return prisma.$transaction(async (tx) => {
    await lockAccount(tx, app.accountId);
    const senders = await tx.sender.findMany({
      where: { accountId: app.accountId },
      select: { id: true },
    });
    return tx.app.create({
      data: {
        ...app,
        kind: "own_url",
        routes: { create: senders.map((sender) => ({ senderId: sender.id })) },
      },
    });
  });
}

// Without this, a sender and an app added at the same moment would not see each other and get no route.
async function lockAccount(tx: Prisma.TransactionClient, accountId: string) {
  await tx.$queryRaw`select id from "Account" where id = ${accountId}::uuid for no key update`;
}

function createToken() {
  return Array.from({ length: 24 }, () =>
    LETTERS_AND_DIGITS.charAt(randomInt(LETTERS_AND_DIGITS.length)),
  ).join("");
}
