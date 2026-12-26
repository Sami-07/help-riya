import { fromPrisma, type PgBoss } from "pg-boss";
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
import { inShortSave } from "./short-save.ts";

/** The ticked events, or without their IDs every event that matches, but not the ones left out. */
export type Selection = {
  filters: EventFilters;
  eventIds?: string[];
  exceptIds?: string[];
  /** Without it they go to every app that the filters show. */
  toAppId?: string;
};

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
  const filters = await prepareSearch(prisma, accountId, selection.filters);
  const deliveries = await findResendable(prisma, accountId, {
    ...selection,
    filters,
  });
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

/** Forgets a question that the owner cancelled. */
export async function cancelResend(
  prisma: PrismaClient,
  accountId: string,
  questionId: string,
) {
  await prisma.resendQuestion.deleteMany({
    where: { id: questionId, accountId },
  });
}

/**
 * For ticks that the browser cannot count, as after "Select all": how many events are ticked, how many of them could go
 * to one app or more, and their deliveries per app, sender and state. An event that she unticked and that no longer matches is not counted anywhere.
 */
export async function countTicked(
  prisma: PrismaClient,
  accountId: string,
  {
    filters: asked,
    eventIds,
    exceptIds,
  }: Pick<Selection, "filters" | "eventIds" | "exceptIds">,
) {
  const filters = await prepareSearch(prisma, accountId, asked);
  const { state } = filters;
  const counted = await Promise.all(
    groupsThatWaited(filters.outageId).map(async (waited) => {
      const events = eventsOf(
        accountId,
        { filters, eventIds, exceptIds },
        waited,
      );
      const deliveries = { some: deliveriesOf({ filters }, waited) };
      const [ticked, toAnyApp, perRoute] = await Promise.all([
        inTime(prisma, filters, (tx) => tx.event.count({ where: events })),
        inTime(prisma, filters, (tx) =>
          tx.event.count({ where: { AND: [events, { deliveries }] } }),
        ),
        // To every app, because the menu has them all, also when the list is filtered by one.
        inTime(prisma, filters, (tx) =>
          tx.delivery.groupBy({
            by: ["routeId", "state"],
            where: { state, event: events },
            _count: true,
          }),
        ),
      ]);
      return { ticked, toAnyApp, perRoute };
    }),
  );
  const perRoute = counted.flatMap(({ perRoute }) => perRoute);
  const routes = await prisma.route.findMany({
    where: { id: { in: perRoute.map(({ routeId }) => routeId) } },
    select: {
      id: true,
      appId: true,
      isOn: true,
      sender: { select: { name: true } },
    },
  });
  return {
    ticked: counted.reduce((sum, { ticked }) => sum + ticked, 0),
    toAnyApp: counted.reduce((sum, { toAnyApp }) => sum + toAnyApp, 0),
    deliveries: routes.flatMap(({ id, appId, isOn, sender }) =>
      perRoute
        .filter(({ routeId }) => routeId === id)
        .map(({ state, _count }) => ({
          appId,
          sender: sender.name,
          isRouteOn: isOn,
          state,
          count: _count,
        })),
    ),
  };
}

/** The oldest first. */
async function findResendable(
  prisma: PrismaClient,
  accountId: string,
  selection: Selection,
) {
  const { filters } = selection;
  // A search takes about as long for a part of the events as for all of them.
  const take =
    filters.search === undefined ? rules.eventsCountedAtOnce : undefined;
  const found: { id: string; appId: string; number: number }[] = [];
  for (const waited of groupsThatWaited(filters.outageId)) {
    const deliveries = deliveriesOf(selection, waited);
    let { olderThan } = filters;
    for (;;) {
      const now = {
        ...selection,
        filters: { ...filters, ...(olderThan && { olderThan }) },
      };
      const events = await inTime(prisma, filters, (tx) =>
        tx.event.findMany({
          where: {
            AND: [
              eventsOf(accountId, now, waited),
              { deliveries: { some: deliveries } },
            ],
          },
          orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
          take,
          select: {
            id: true,
            receivedAt: true,
            deliveries: {
              where: deliveries,
              select: { id: true, appId: true, number: true },
            },
          },
        }),
      );
      // Not all in one push: more than about 125,000 arguments are too many for it.
      for (const { deliveries } of events) found.push(...deliveries);
      olderThan = events.at(-1);
      if (events.length !== take) break;
    }
  }
  return found.sort((one, other) => one.number - other.number);
}

const eventsOf = (
  accountId: string,
  { filters, eventIds, exceptIds }: Selection,
  waited: Prisma.DeliveryWhereInput,
) =>
  ({
    ...matching(accountId, filters, waited),
    id: { in: eventIds, notIn: exceptIds },
  }) satisfies Prisma.EventWhereInput;

/** Of each event only the deliveries that match, so "Stuck" never re-sends a Delivered one beside it. */
const deliveriesOf = (
  { filters, toAppId }: Selection,
  waited: Prisma.DeliveryWhereInput,
) =>
  ({
    // An outage is of one app. To an app that she chose, the events that waited in it go all the same.
    AND: toAppId ? {} : waited,
    appId: toAppId ?? filters.appId,
    state: filters.state,
    NOT: { state: "waiting" },
    route: { isOn: true },
  }) satisfies Prisma.DeliveryWhereInput;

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
