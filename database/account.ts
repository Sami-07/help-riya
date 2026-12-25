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

/** The account of a login. It is made the first time the login opens the dashboard. */
export async function openAccount(
  prisma: PrismaClient,
  clerkUserId: string,
  readEmail: () => Promise<string>,
) {
  const account = await prisma.account.findUnique({ where: { clerkUserId } });
  if (account) return account;
  // Two pages opened at once both get here. With an empty `update` Prisma reads and then inserts, and one would fail.
  return prisma.account.upsert({
    where: { clerkUserId },
    create: { clerkUserId, email: await readEmail(), hasRealInbox: true },
    update: { clerkUserId },
  });
}

export async function saveTimeZone(
  prisma: PrismaClient,
  accountId: string,
  timeZone: string,
) {
  await prisma.account.update({ where: { id: accountId }, data: { timeZone } });
}

/** Everything the account has set up, oldest first, with the time of each sender's newest event. */
export async function findSendersAndApps(
  prisma: PrismaClient,
  accountId: string,
) {
  const [senders, apps] = await Promise.all([
    prisma.sender.findMany({
      where: { accountId },
      orderBy: { id: "asc" },
      select: {
        id: true,
        kind: true,
        name: true,
        token: true,
      },
    }),
    prisma.app.findMany({
      where: { accountId },
      orderBy: { id: "asc" },
      select: {
        id: true,
        name: true,
        kind: true,
        url: true,
        testAppSwitch: true,
        minutesBeforeFailingMessage: true,
      },
    }),
  ]);
  return {
    senders: await Promise.all(
      senders.map(async (sender) => {
        // One query each: asked for with the senders, Prisma reads every event of all of them.
        const lastEvent = await prisma.event.findFirst({
          where: { senderId: sender.id },
          orderBy: { receivedAt: "desc" },
          select: { receivedAt: true },
        });
        return { ...sender, lastEventAt: lastEvent?.receivedAt ?? null };
      }),
    ),
    apps,
  };
}

export function receivingUrl(
  receiverUrl: string,
  { kind, token }: { kind: SenderKind; token: string },
) {
  return new URL(`/${kind}/${token}`, receiverUrl).href;
}

/** Whether the URL is on the receiver's own host. As an app's URL it would send each event back to us. */
export function isOnReceiver(receiverUrl: string, url: string) {
  return new URL(url).host === new URL(receiverUrl).host;
}

/** The sender goes to every app of the account except the unticked ones. */
export function addSender(
  prisma: PrismaClient,
  sender: { accountId: string; kind: SenderKind; name: string },
  untickedAppIds: string[] = [],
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
        routes: {
          create: apps
            .filter((app) => !untickedAppIds.includes(app.id))
            .map((app) => ({ appId: app.id })),
        },
      },
    });
  });
}

/** The app receives from every sender of the account except the unticked ones. */
export function addApp(
  prisma: PrismaClient,
  app: { accountId: string; name: string; url: string },
  untickedSenderIds: string[] = [],
) {
  return createApp(prisma, { ...app, kind: "own_url" }, untickedSenderIds);
}

/** Adds an app that we host. `testAppsUrl` is where the test-app program runs. */
export function addTestApp(
  prisma: PrismaClient,
  app: { accountId: string; name: string },
  testAppsUrl: string,
  untickedSenderIds: string[] = [],
) {
  const token = createToken();
  return createApp(
    prisma,
    {
      ...app,
      kind: "test_app",
      url: new URL(token, testAppsUrl).href,
      testAppToken: token,
      testAppSwitch: "working",
      minutesBeforeFailingMessage: 1,
    },
    untickedSenderIds,
  );
}

function createApp(
  prisma: PrismaClient,
  app: Omit<Prisma.AppUncheckedCreateInput, "routes">,
  untickedSenderIds: string[],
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
        routes: {
          create: senders
            .filter((sender) => !untickedSenderIds.includes(sender.id))
            .map((sender) => ({ senderId: sender.id })),
        },
      },
    });
  });
}

export async function renameSender(
  prisma: PrismaClient,
  accountId: string,
  senderId: string,
  name: string,
) {
  await prisma.sender.update({
    where: { id: senderId, accountId },
    data: { name },
  });
}

export async function changeApp(
  prisma: PrismaClient,
  accountId: string,
  appId: string,
  { name, url }: { name: string; url?: string | undefined },
) {
  await prisma.app.update({
    where: { id: appId, accountId },
    data: { name, url },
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
