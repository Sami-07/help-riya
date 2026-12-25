import { createPrisma, openPool } from "database/client";
import { turnRouteOff, turnRouteOn } from "database/controls";
import { openQueue } from "database/open-queue";
import {
  countResendable,
  countResendablePerApp,
  resendCounted,
} from "database/resend";
import { afterAll, expect, test } from "vitest";
import { apps, databaseUrl, prisma, sendTo } from "./event-path.ts";

// The limits of the dashboard's own connections.
const limits = { connectionTimeoutMillis: 5_000, query_timeout: 5_000 };
const pool = openPool(databaseUrl, limits);
const dashboard = createPrisma(pool);
const boss = openQueue(openPool(databaseUrl, { ...limits, max: 1 }), "pgboss");
afterAll(async () => {
  await boss.stop();
  await dashboard.$disconnect();
});

const timed = async <Result>(what: string, run: () => Promise<Result>) => {
  const started = Date.now();
  const result = await run();
  console.log(`${what}: ${String(Date.now() - started)} ms`);
  return result;
};

test("100,000 deliveries of 50,000 events are counted and re-sent", async () => {
  const two = [apps.add(), apps.add()];
  const { accountId, post } = await sendTo(two.map(({ url }) => url));
  await timed("50,000 events arrive", async () => {
    let left = 50_000;
    await Promise.all(
      Array.from({ length: 20 }, async () => {
        while (left > 0) {
          left -= 1;
          await post('{"type":"payment_intent.succeeded"}');
        }
      }),
    );
  });
  const routes = await prisma.route.findMany({ where: { app: { accountId } } });
  await timed("untick and tick both", async () => {
    for (const { appId, senderId } of routes) {
      while (!(await turnedOff(appId, senderId)));
      await turnRouteOn(prisma, boss, accountId, appId, senderId);
    }
  });
  async function turnedOff(appId: string, senderId: string) {
    await turnRouteOff(prisma, boss, accountId, appId, senderId);
    return (
      (await prisma.delivery.count({
        where: { appId, state: "waiting" },
      })) === 0
    );
  }
  await prisma.$executeRaw`analyze`;

  const perApp = await timed("the number on the button", () =>
    countResendablePerApp(dashboard, accountId, {}),
  );
  expect(Object.values(perApp)).toEqual([50_000, 50_000]);
  const { id, apps: counted } = await timed("the question", () =>
    countResendable(dashboard, accountId, { filters: {} }),
  );
  expect(counted.map(({ count }) => count)).toEqual([50_000, 50_000]);
  expect(
    await timed("the press", () =>
      resendCounted(dashboard, boss, accountId, id),
    ),
  ).toBe(100_000);
  expect(await prisma.delivery.count({ where: { state: "waiting" } })).toBe(
    100_000,
  );
}, 1_000_000);
