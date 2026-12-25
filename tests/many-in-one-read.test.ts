import { turnRouteOff, turnRouteOn } from "database/controls";
import { openQueue } from "database/open-queue";
import { countResendable } from "database/resend";
import { afterAll, expect, test } from "vitest";
import { apps, openJobs, pool, prisma, sendTo } from "./event-path.ts";

const boss = openQueue(pool, "pgboss");
afterAll(() => boss.stop());

// One call with more than about 125,000 arguments is too much for Node.
test("a question can count more than 125,000 deliveries that are read in one go", async () => {
  const { accountId, post } = await sendTo(
    Array.from({ length: 101 }, () => apps.add().url),
  );
  let left = 1_300;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (left-- > 0) await post();
    }),
  );
  // Then they are all Not sent, without a worker.
  for (const { appId, senderId } of await prisma.route.findMany({
    where: { app: { accountId } },
  })) {
    await turnRouteOff(prisma, boss, accountId, appId, senderId);
    await turnRouteOn(prisma, boss, accountId, appId, senderId);
  }
  const { apps: counted } = await countResendable(prisma, accountId, {
    filters: {},
  });
  expect(counted.map(({ count }) => count)).toEqual(Array(101).fill(1_300));
  expect(await openJobs()).toEqual([]);
  // Nothing was sent, and the check that follows every test cannot read this many.
  await pool.query('truncate "Account" cascade');
}, 180_000);
