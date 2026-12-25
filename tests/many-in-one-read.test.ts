import { countResendable } from "database/resend";
import { test, expect } from "vitest";
import { apps, prisma, runWorker, sendTo } from "./event-path.ts";
import { turnRouteOff, turnRouteOn } from "database/controls";
import { openQueue } from "database/open-queue";
import { pool } from "./event-path.ts";

const boss = openQueue(pool, "pgboss");

test("131,300 deliveries are found in one read", async () => {
  void runWorker;
  const { accountId, post } = await sendTo(
    Array.from({ length: 101 }, () => apps.add().url),
  );
  let left = 1_300;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (left > 0) {
        left -= 1;
        await post();
      }
    }),
  );
  for (const { appId, senderId } of await prisma.route.findMany({
    where: { app: { accountId } },
  })) {
    await turnRouteOff(prisma, boss, accountId, appId, senderId);
    await turnRouteOn(prisma, boss, accountId, appId, senderId);
  }
  const { apps: counted } = await countResendable(prisma, accountId, {
    filters: {},
  });
  expect(counted.reduce((sum, { count }) => sum + count, 0)).toBe(131_300);
  console.log("all 131,300 counted");
}, 1_000_000);
