import { fromPrisma, type PgBoss } from "pg-boss";
import { matching, type EventFilters } from "./events.ts";
import type { PrismaClient } from "./generated/client.ts";
import { DELIVERY_QUEUE, type DeliveryJob } from "./queue.ts";
import { rules } from "./rules.ts";

/**
 * What a re-send of these events would send, per app and oldest first. Without event IDs it is every event that
 * matches. Of each event only the deliveries that match count, so "Stuck" never re-sends a Delivered one beside it.
 */
export async function findResendable(
  prisma: PrismaClient,
  accountId: string,
  filters: EventFilters,
  eventIds?: string[],
) {
  const deliveries = await prisma.delivery.findMany({
    where: {
      event: { ...matching(accountId, filters), id: { in: eventIds } },
      appId: filters.appId,
      state: filters.state,
      NOT: { state: "waiting" },
      route: { isOn: true },
    },
    orderBy: { number: "asc" },
    select: { id: true, app: { select: { id: true, name: true } } },
  });
  const perApp = new Map<
    string,
    { app: { id: string; name: string }; deliveryIds: string[] }
  >();
  for (const { id, app } of deliveries) {
    const ofApp = perApp.get(app.id) ?? { app, deliveryIds: [] };
    ofApp.deliveryIds.push(id);
    perApp.set(app.id, ofApp);
  }
  return [...perApp.values()];
}

/**
 * Sends finished deliveries again, each with a fresh 5 tries, and returns how many. One that is still on its way, whose
 * route is off or that belongs to another account is left as it is. On a paused route the worker holds them.
 */
export async function resendDeliveries(
  prisma: PrismaClient,
  boss: PgBoss,
  accountId: string,
  deliveryIds: string[],
) {
  await boss.start();
  let resent = 0;
  const step = rules.deliveriesPerCatchUpStep;
  for (let from = 0; from < deliveryIds.length; from += step)
    resent += await resendStep(
      prisma,
      boss,
      accountId,
      deliveryIds.slice(from, from + step),
    );
  return resent;
}

function resendStep(
  prisma: PrismaClient,
  boss: PgBoss,
  accountId: string,
  deliveryIds: string[],
) {
  return prisma.$transaction(
    async (tx) => {
      // Turning a route off locks it too, so nothing can go out after that. In one order, so two re-sends never deadlock.
      const routes = await tx.$queryRaw<{ id: string; isOn: boolean }[]>`
        select route.id, route."isOn"
        from "Route" route join "App" app on app.id = route."appId"
        where app."accountId" = ${accountId}::uuid
          and route.id in (select "routeId" from "Delivery" where id = any(${deliveryIds}::uuid[]))
        order by route.id
        for no key update of route`;
      const routesOn = routes.filter(({ isOn }) => isOn).map(({ id }) => id);

      const now = new Date();
      const queued = await tx.$queryRaw<
        { id: string; number: number; appId: string; jobId: string }[]
      >`
        update "Delivery"
        set state = 'waiting', "triesLeft" = ${rules.triesPerDelivery}, "nextTryAt" = ${now}, "finishedAt" = null,
          "resentAt" = "resentAt" || ${now}::timestamptz(3), "jobId" = gen_random_uuid()
        where id = any(${deliveryIds}::uuid[]) and "routeId" = any(${routesOn}::uuid[]) and state <> 'waiting'
        returning id, number, "appId", "jobId"`;
      await boss.insert(
        DELIVERY_QUEUE,
        queued.map(({ id, number, appId, jobId }) => ({
          id: jobId,
          data: { deliveryId: id } satisfies DeliveryJob,
          group: { id: appId },
          // pg-boss takes the highest priority first, so the oldest delivery goes out first.
          priority: -number,
        })),
        { db: fromPrisma(tx) },
      );
      return queued.length;
    },
    { maxWait: 5_000, timeout: 5_000 },
  );
}
