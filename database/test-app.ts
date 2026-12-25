import type { PrismaClient, TestAppSwitch } from "./generated/client.ts";
import { rules } from "./rules.ts";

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
