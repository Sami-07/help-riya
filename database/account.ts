import { randomInt } from "node:crypto";
import { assertUrl } from "./app-url.ts";
import { demoAddresses } from "./demo-logins.ts";
import { firstFreeName, numberedName } from "./free-name.ts";
import type { Prisma, PrismaClient, SenderKind } from "./generated/client.ts";
import { tellNameTaken } from "./name-taken.ts";
import { inShortSave } from "./short-save.ts";
import { switchNow } from "./test-app.ts";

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
  const email = await readEmail();
  // Two pages opened at once both get here. With an empty `update` Prisma reads and then inserts, and one would fail.
  return prisma.account.upsert({
    where: { clerkUserId },
    create: { clerkUserId, email, hasRealInbox: !hasNoInbox(email) },
    update: { clerkUserId },
  });
}

// An email to a test address of Clerk or to a ready-made login would come back to Resend as undelivered.
const hasNoInbox = (email: string) =>
  email.includes("+clerk_test@") || demoAddresses.includes(email);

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
        testAppWaitSeconds: true,
        testAppRefusesUntil: true,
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
    apps: apps.map((app) => ({ ...app, testAppSwitch: switchNow(app) })),
  };
}

export function receivingUrl(
  receiverUrl: string,
  { kind, token }: { kind: SenderKind; token: string },
) {
  return new URL(`/${kind}/${token}`, receiverUrl).href;
}

/** The sender goes to every app of the account except the unticked ones. */
export function addSender(
  prisma: PrismaClient,
  sender: { accountId: string; kind: SenderKind; name: string },
  untickedAppIds: string[] = [],
) {
  return prisma
    .$transaction(async (tx) => {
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
    })
    .catch(tellNameTaken("sender", sender.name));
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
  return createApp(prisma, newTestApp(app, testAppsUrl), untickedSenderIds);
}

/**
 * Adds Stripe, Shopify and GitHub as senders and two test apps. Every sender of the account goes to the new apps, and the
 * new senders to every app. A name that is taken gets a number. An account that already has one of the three senders is
 * left as it is.
 */
export function setUpTest(
  prisma: PrismaClient,
  accountId: string,
  testAppsUrl: string,
) {
  return prisma.$transaction(async (tx) => {
    await lockAccount(tx, accountId);
    const others = await tx.sender.findMany({
      where: { accountId },
      select: { id: true, kind: true },
    });
    if (others.some(({ kind }) => kind !== "other")) return;
    // In Postgres's own small letters, which are what it compares.
    const takenByApps = await tx.$queryRaw<{ name: string }[]>`
      select lower(btrim(name)) as name from "App" where "accountId" = ${accountId}::uuid`;
    const takenBySenders = await tx.$queryRaw<{ name: string }[]>`
      select lower(btrim(name)) as name from "Sender" where "accountId" = ${accountId}::uuid`;
    const appNames = takenByApps.map(({ name }) => name);
    for (let added = 0; added < 2; added += 1) {
      const name = firstFreeName(
        appNames,
        (number) => `Test app ${String(number)}`,
      );
      appNames.push(name);
      await tx.app.create({
        data: {
          ...newTestApp({ accountId, name }, testAppsUrl),
          routes: { create: others.map(({ id }) => ({ senderId: id })) },
        },
      });
    }
    const apps = await tx.app.findMany({
      where: { accountId },
      orderBy: { id: "asc" },
      select: { id: true },
    });
    for (const [kind, name] of [
      ["stripe", "Stripe"],
      ["shopify", "Shopify"],
      ["github", "GitHub"],
    ] as const)
      await tx.sender.create({
        data: {
          accountId,
          kind,
          name: numberedName(
            takenBySenders.map((sender) => sender.name),
            name,
          ),
          token: createToken(),
          routes: { create: apps.map(({ id }) => ({ appId: id })) },
        },
      });
  });
}

function newTestApp(
  app: { accountId: string; name: string },
  testAppsUrl: string,
) {
  const token = createToken();
  return {
    ...app,
    kind: "test_app" as const,
    url: new URL(token, testAppsUrl).href,
    testAppToken: token,
    testAppSwitch: "working" as const,
    minutesBeforeFailingMessage: 1,
  };
}

async function createApp(
  prisma: PrismaClient,
  app: Omit<Prisma.AppUncheckedCreateInput, "routes">,
  untickedSenderIds: string[],
) {
  assertUrl(app.url);
  return prisma
    .$transaction(async (tx) => {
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
    })
    .catch(tellNameTaken("app", app.name));
}

export async function renameSender(
  prisma: PrismaClient,
  accountId: string,
  senderId: string,
  name: string,
) {
  await inShortSave(prisma, async (tx) => {
    await lockAccount(tx, accountId);
    await tx.sender.update({
      where: { id: senderId, accountId },
      data: { name },
    });
  }).catch(tellNameTaken("sender", name));
}

/**
 * Without this, a sender and an app added at the same moment would not see each other and get no route, and a name that
 * "Set up a test" found free could be taken before it is saved.
 */
export async function lockAccount(
  tx: Prisma.TransactionClient,
  accountId: string,
) {
  await tx.$queryRaw`select id from "Account" where id = ${accountId}::uuid for no key update`;
}

export function createToken() {
  return Array.from({ length: 24 }, () =>
    LETTERS_AND_DIGITS.charAt(randomInt(LETTERS_AND_DIGITS.length)),
  ).join("");
}
