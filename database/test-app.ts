import type { PrismaClient, TestAppSwitch } from "./generated/client.ts";
import { rules } from "./rules.ts";

export const DEFAULT_TEST_APP_WAIT_SECONDS = 90;
// We never wait less than our usual minute, so a shorter one would show nothing.
export const TEST_APP_WAITS_SECONDS = [DEFAULT_TEST_APP_WAIT_SECONDS, 180, 600];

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
    data: { testAppSwitch: position },
  });
}

/** How long the test app asks us to wait from its next answer on, while its switch is on Rate limited. */
export async function setTestAppWait(
  prisma: PrismaClient,
  accountId: string,
  appId: string,
  seconds: number,
) {
  if (!TEST_APP_WAITS_SECONDS.includes(seconds))
    throw new Error("The wait can be 90, 180 or 600 seconds");
  await prisma.app.update({
    where: { id: appId, accountId, kind: "test_app" },
    data: { testAppWaitSeconds: seconds },
  });
}
