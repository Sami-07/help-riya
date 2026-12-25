import { fromPrisma, type PgBoss } from "pg-boss";
import { matching, type EventFilters } from "./events.ts";
import type { Prisma, PrismaClient } from "./generated/client.ts";
import { DELIVERY_QUEUE, type DeliveryJob } from "./queue.ts";
import { rules } from "./rules.ts";

/** The ticked events, or without their IDs every event that matches. */
export type Selection = { filters: EventFilters; eventIds?: string[] };

/**
 * What a re-send of these events would send: how many to each app, and when the last of them finished. The re-send
 * takes that time, so that it sends what was asked about and nothing that finished later.
 */
export async function countResendable(
  prisma: PrismaClient,
  accountId: string,
  selection: Selection,
) {
  const perApp = await prisma.delivery.groupBy({
    by: ["appId"],
    where: resendable(accountId, selection),
    orderBy: { appId: "asc" },
    _count: true,
    _max: { finishedAt: true },
  });
  const apps = await prisma.app.findMany({
    where: { id: { in: perApp.map(({ appId }) => appId) } },
    select: { id: true, name: true },
  });
  const finished = perApp.map(({ _max }) => Number(_max.finishedAt));
  return {
    apps: perApp.flatMap(({ appId, _count: count }) => {
      const app = apps.find(({ id }) => id === appId);
      return app ? [{ app, count }] : [];
    }),
    finishedUpTo: finished.length > 0 ? new Date(Math.max(...finished)) : null,
  };
}

/** Sends them again, oldest first, and returns how many. */
export async function resendSelected(
  prisma: PrismaClient,
  boss: PgBoss,
  accountId: string,
  selection: Selection,
  finishedUpTo: Date,
) {
  const deliveries = await prisma.delivery.findMany({
    where: {
      ...resendable(accountId, selection),
      finishedAt: { lte: finishedUpTo },
    },
    orderBy: { number: "asc" },
    select: { id: true },
  });
  const ids = deliveries.map(({ id }) => id);
  return resendDeliveries(prisma, boss, accountId, ids);
}

/** Of each event only the deliveries that match, so "Stuck" never re-sends a Delivered one beside it. */
function resendable(accountId: string, { filters, eventIds }: Selection) {
  return {
    event: { ...matching(accountId, filters), id: { in: eventIds } },
    appId: filters.appId,
    state: filters.state,
    NOT: { state: "waiting" },
    route: { isOn: true },
  } satisfies Prisma.DeliveryWhereInput;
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

      // The outage it waited in keeps how it ended there. The new run may wait in another one.
      await tx.$executeRaw`
        insert into "WaitedRun" ("deliveryId", resend, "outageId", state, "finishedAt")
        select id, coalesce(cardinality("resentAt"), 0), "outageId", state, "finishedAt"
        from "Delivery"
        where id = any(${deliveryIds}::uuid[]) and "routeId" = any(${routesOn}::uuid[]) and state <> 'waiting'
          and "outageId" is not null`;
      const now = new Date();
      const queued = await tx.$queryRaw<
        { id: string; number: number; appId: string; jobId: string }[]
      >`
        update "Delivery"
        set state = 'waiting', "triesLeft" = ${rules.triesPerDelivery}, "nextTryAt" = ${now}, "finishedAt" = null,
          "resentAt" = "resentAt" || ${now}::timestamptz(3), "jobId" = gen_random_uuid(),
          "outageId" = null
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
