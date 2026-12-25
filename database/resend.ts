import { fromPrisma, type PgBoss } from "pg-boss";
import { inShortSave } from "./controls.ts";
import { inTime, matching, type EventFilters } from "./events.ts";
import { Prisma, type PrismaClient } from "./generated/client.ts";
import { DELIVERY_QUEUE, type DeliveryJob } from "./queue.ts";
import { rules } from "./rules.ts";

/** The ticked events, or without their IDs every event that matches. */
export type Selection = { filters: EventFilters; eventIds?: string[] };

/**
 * What a re-send of these events would send: how many to each app. Exactly which deliveries these are is saved, so that
 * the press sends these and nothing else, whatever has changed by then. The list is too long to go through the browser.
 */
export async function countResendable(
  prisma: PrismaClient,
  accountId: string,
  selection: Selection,
) {
  const askedAt = new Date();
  const deliveries = await inTime(prisma, selection.filters, (tx) =>
    tx.delivery.findMany({
      where: resendable(accountId, selection),
      orderBy: { number: "asc" },
      select: { id: true, appId: true },
    }),
  );
  const perApp = new Map<string, number>();
  for (const { appId } of deliveries)
    perApp.set(appId, (perApp.get(appId) ?? 0) + 1);
  const apps = await prisma.app.findMany({
    where: { id: { in: [...perApp.keys()] } },
    orderBy: { id: "asc" },
    select: { id: true, name: true, pausedByOwnerAt: true },
  });
  const { id } = await prisma.resendQuestion.create({
    data: { accountId, askedAt, deliveryIds: deliveries.map(({ id }) => id) },
    select: { id: true },
  });
  return {
    id,
    apps: apps.map(({ id, name, pausedByOwnerAt }) => ({
      app: { id, name, isPausedByOwner: pausedByOwnerAt !== null },
      count: perApp.get(id) ?? 0,
    })),
  };
}

/** Sends what the question counted, and returns how many. What was re-sent since the question is left out. */
export async function resendCounted(
  prisma: PrismaClient,
  boss: PgBoss,
  accountId: string,
  questionId: string,
) {
  const { deliveryIds, askedAt } =
    await prisma.resendQuestion.findUniqueOrThrow({
      where: { id: questionId, accountId },
    });
  return resendDeliveries(prisma, boss, accountId, deliveryIds, askedAt);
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
