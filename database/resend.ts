import { fromPrisma, type PgBoss } from "pg-boss";
import { inShortSave } from "./controls.ts";
import {
  groupsThatWaited,
  inTime,
  matching,
  prepareSearch,
  type EventFilters,
} from "./events.ts";
import { Prisma, type PrismaClient } from "./generated/client.ts";
import { DELIVERY_QUEUE, type DeliveryJob } from "./queue.ts";
import { rules } from "./rules.ts";

/** The ticked events, or without their IDs every event that matches. */
export type Selection = { filters: EventFilters; eventIds?: string[] };

/**
 * What a re-send of these events would send: how many to each app, and exactly which deliveries. The press sends these
 * and nothing else, whatever has changed by then.
 */
export async function countResendable(
  prisma: PrismaClient,
  accountId: string,
  { filters: asked, eventIds }: Selection,
) {
  const askedAt = new Date();
  const filters = await prepareSearch(prisma, accountId, asked);
  const limit = rules.deliveriesPerResend;
  const found = await Promise.all(
    groupsThatWaited(filters.outageId).map((waited) =>
      inTime(prisma, filters, (tx) =>
        tx.delivery.findMany({
          where: resendable(accountId, { filters, eventIds }, waited),
          orderBy: [{ finishedAt: "asc" }, { number: "asc" }],
          take: limit + 1,
          select: { id: true, number: true, appId: true, finishedAt: true },
        }),
      ),
    ),
  );
  const matches = found.flat();
  const deliveries = matches
    .sort(
      (one, other) =>
        // As in the database, one that never finished comes last.
        (one.finishedAt?.getTime() ?? Infinity) -
          (other.finishedAt?.getTime() ?? Infinity) ||
        one.number - other.number,
    )
    .slice(0, limit)
    .sort((one, other) => one.number - other.number);
  const apps = await prisma.app.findMany({
    where: { id: { in: deliveries.map(({ appId }) => appId) } },
    orderBy: { id: "asc" },
    select: { id: true, name: true, pausedByOwnerAt: true },
  });
  return {
    apps: apps.map(({ id, name, pausedByOwnerAt }) => ({
      app: { id, name, isPausedByOwner: pausedByOwnerAt !== null },
      count: deliveries.filter(({ appId }) => appId === id).length,
    })),
    deliveryIds: deliveries.map(({ id }) => id),
    askedAt,
    /** The most that one re-send takes, when more than that match. The ones that finished longest ago are taken. */
    limit: matches.length > limit ? limit : null,
  };
}

/** Of each event only the deliveries that match, so "Stuck" never re-sends a Delivered one beside it. */
function resendable(
  accountId: string,
  { filters, eventIds }: Selection,
  waited: Prisma.DeliveryWhereInput,
) {
  return {
    event: { ...matching(accountId, filters, waited), id: { in: eventIds } },
    appId: filters.appId,
    state: filters.state,
    NOT: { state: "waiting" },
    route: { isOn: true },
    AND: waited,
  } satisfies Prisma.DeliveryWhereInput;
}

/**
 * Sends finished deliveries again, each with a fresh 5 tries, and returns how many. One that is still on its way, that
 * was re-sent since the owner was asked, whose route is off or that belongs to another account is left as it is. On a
 * paused route the worker holds them.
 */
export async function resendDeliveries(
  prisma: PrismaClient,
  boss: PgBoss,
  accountId: string,
  deliveryIds: string[],
  askedAt = new Date(),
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
      askedAt,
    );
  return resent;
}

function resendStep(
  prisma: PrismaClient,
  boss: PgBoss,
  accountId: string,
  deliveryIds: string[],
  askedAt: Date,
) {
  return inShortSave(prisma, async (tx) => {
    // Turning a route off locks it too, so nothing can go out after that. In one order, so two re-sends never deadlock.
    const routes = await tx.$queryRaw<{ id: string; isOn: boolean }[]>`
      select route.id, route."isOn"
      from "Route" route join "App" app on app.id = route."appId"
      where app."accountId" = ${accountId}::uuid
        and route.id in (select "routeId" from "Delivery" where id = any(${deliveryIds}::uuid[]))
      order by route.id
      for no key update of route`;
    const routesOn = routes.filter(({ isOn }) => isOn).map(({ id }) => id);
    const canBeResent = Prisma.sql`id = any(${deliveryIds}::uuid[]) and "routeId" = any(${routesOn}::uuid[])
      and state <> 'waiting' and ("resentAt"[cardinality("resentAt")] > ${askedAt}) is not true`;

    // The history and the outage it waited in keep how it ended. The new run may wait in another outage.
    await tx.$executeRaw`
      insert into "EarlierRun" ("deliveryId", resend, "outageId", state, "finishedAt")
      select id, coalesce(cardinality("resentAt"), 0), "outageId", state, "finishedAt"
      from "Delivery" where ${canBeResent}`;
    const now = new Date();
    const queued = await tx.$queryRaw<
      { id: string; number: number; appId: string; jobId: string }[]
    >`
      update "Delivery"
      set state = 'waiting', "triesLeft" = ${rules.triesPerDelivery}, "nextTryAt" = ${now}, "finishedAt" = null,
        "resentAt" = "resentAt" || ${now}::timestamptz(3), "jobId" = gen_random_uuid(),
        "outageId" = null
      where ${canBeResent}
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
  });
}
