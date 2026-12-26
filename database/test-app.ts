import type { App, PrismaClient, TestAppSwitch } from "./generated/client.ts";
import { rules } from "./rules.ts";

/** Where the switch is now. It is back on Working by itself once the wait of Rate limited is over. */
export const switchNow = (
  app: Pick<App, "testAppSwitch" | "testAppRefusesUntil">,
) =>
  app.testAppSwitch === "rate_limited" &&
  app.testAppRefusesUntil !== null &&
  app.testAppRefusesUntil.getTime() <= Date.now()
    ? "working"
    : app.testAppSwitch;

/** How long it refuses events on Rate limited: the shortest wait until the owner picks one. */
export const testAppWait = (seconds: number | null) =>
  seconds ?? Math.min(...rules.testAppWaitsSeconds);

/** What came in at a test app of the account: how many events, and the ones that came in last, up to the limit. It acted on each once. */
export async function listReceipts(
  prisma: PrismaClient,
  accountId: string,
  appId: string,
  limit: number,
) {
  const where = { appId, app: { accountId } };
  const [total, newest] = await Promise.all([
    prisma.testAppReceipt.count({ where }),
    prisma.testAppReceipt.findMany({
      where,
      orderBy: [{ lastAt: "desc" }, { eventId: "asc" }],
      take: Math.min(limit, rules.testAppLinesAtMost),
      select: {
        eventId: true,
        timesReceived: true,
        firstAt: true,
        lastAt: true,
      },
    }),
  ]);
  return { total, newest };
}

/** The next request that the test app gets is answered in the new way. */
export function setTestAppSwitch(
  prisma: PrismaClient,
  accountId: string,
  appId: string,
  position: TestAppSwitch,
) {
  return prisma.app.update({
    where: { id: appId, accountId, kind: "test_app" },
    data: { testAppSwitch: position, testAppRefusesUntil: null },
  });
}

/** Turns the switch to Rate limited with this wait, which starts at the next event that the test app refuses. */
export async function setTestAppWait(
  prisma: PrismaClient,
  accountId: string,
  appId: string,
  seconds: number,
) {
  if (!rules.testAppWaitsSeconds.includes(seconds))
    throw new Error(
      `The wait of a test app can't be ${String(seconds)} seconds`,
    );
  await prisma.app.update({
    where: { id: appId, accountId, kind: "test_app" },
    data: {
      testAppSwitch: "rate_limited",
      testAppWaitSeconds: seconds,
      testAppRefusesUntil: null,
    },
  });
}

/** Until when the test app refuses events. The first one that it refuses starts the wait. */
export async function findEndOfWait(
  prisma: PrismaClient,
  app: Pick<App, "id" | "testAppWaitSeconds" | "testAppRefusesUntil">,
) {
  if (app.testAppRefusesUntil) return app.testAppRefusesUntil;
  const until = new Date(
    Date.now() + testAppWait(app.testAppWaitSeconds) * 1000,
  );
  const { count } = await prisma.app.updateMany({
    where: {
      id: app.id,
      testAppSwitch: "rate_limited",
      testAppRefusesUntil: null,
    },
    data: { testAppRefusesUntil: until },
  });
  if (count === 1) return until;
  // Another event that came in at the same time was first.
  const { testAppRefusesUntil } = await prisma.app.findUniqueOrThrow({
    where: { id: app.id },
    select: { testAppRefusesUntil: true },
  });
  return testAppRefusesUntil ?? until;
}
