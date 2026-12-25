import {
  DeliveryState,
  type PrismaClient,
  type Route,
} from "./generated/client.ts";
import { findOpenCheck, secondsBetweenChecks } from "./route.ts";
import { rules } from "./rules.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * An app of the account as its page shows it: its state and since when, what is waiting and stuck, the last reply, and
 * the same for each of its routes, with what came in during the last 24 hours.
 */
export async function findApp(
  prisma: PrismaClient,
  accountId: string,
  appId: string,
) {
  // It comes from the address of a page, and Postgres gives an error for anything else.
  if (!UUID.test(appId)) return null;
  const app = await prisma.app.findUnique({
    where: { id: appId, accountId },
    include: {
      routes: {
        orderBy: { id: "asc" },
        include: { sender: { select: { kind: true, name: true } } },
      },
      outages: { where: { endedAt: null } },
    },
  });
  if (!app) return null;
  const isPausedByOwner = app.pausedByOwnerAt !== null;
  const aDayAgo = new Date(Date.now() - DAY_MS);
  const routes = await Promise.all(
    app.routes.map(async (route) => {
      const isFailing = route.state === "paused";
      const isPaused = isFailing || isPausedByOwner;
      const [
        waiting,
        stuck,
        isSendingAgain,
        openCheck,
        reply,
        arrived,
        failedTry,
      ] = await Promise.all([
        prisma.delivery.count({
          where: { routeId: route.id, state: "waiting" },
        }),
        prisma.delivery.count({
          where: { routeId: route.id, state: "stuck" },
        }),
        isPaused || !route.isOn || route.heldUpTo === null
          ? false
          : isHeldGoingOut(prisma, route),
        findOpenCheck(prisma, route),
        findLastReply(prisma, route.id),
        countArrived(prisma, route, aDayAgo),
        prisma.try.findFirst({
          where: {
            routeId: route.id,
            outcome: "failure",
            finishedAt: { gte: aDayAgo },
          },
          select: { id: true },
        }),
      ]);
      return {
        ...route,
        waiting,
        stuck,
        held: isPaused ? waiting : 0,
        isSendingAgain,
        isBeingChecked: openCheck !== null,
        /** How often we check it at this moment, or null when we do not. */
        secondsBetweenChecks:
          isFailing && !isPausedByOwner && route.checkingStoppedAt === null
            ? secondsBetweenChecks(route)
            : null,
        lastReply: reply,
        last24Hours: { ...arrived, hasFailedTry: failedTry !== null },
      };
    }),
  );

  const failing = routes.filter(({ state }) => state === "paused");
  // A sender that gets through must not hide what the app answers to the one that does not.
  const [lastReply = null] = (failing.length > 0 ? failing : routes)
    .flatMap((route) => route.lastReply ?? [])
    .toSorted(
      (one, other) => Number(other.finishedAt) - Number(one.finishedAt),
    );
  return {
    ...app,
    routes,
    state: isPausedByOwner
      ? ("paused_by_owner" as const)
      : failing.length > 0
        ? ("failing" as const)
        : ("working" as const),
    since:
      app.pausedByOwnerAt ??
      (failing.length > 0 ? (app.outages[0]?.failingSince ?? null) : null),
    waiting: routes.reduce((sum, route) => sum + route.waiting, 0),
    stuck: routes.reduce((sum, route) => sum + route.stuck, 0),
    last24Hours: {
      arrived: routes.reduce(
        (sum, { last24Hours: { arrived } }) => sum + arrived,
        0,
      ),
      delivered: routes.reduce(
        (sum, { last24Hours: { delivered } }) => sum + delivered,
        0,
      ),
      hasFailedTry: routes.some(({ last24Hours }) => last24Hours.hasFailedTry),
    },
    lastReply,
  };
}

/** Finds the first one and counts from its number on. A join with every event of the day would read a row for each. */
async function countArrived(
  prisma: PrismaClient,
  { id: routeId, senderId }: Route,
  since: Date,
) {
  const first = await prisma.delivery.findFirst({
    where: { routeId, event: { senderId, receivedAt: { gte: since } } },
    orderBy: { event: { receivedAt: "asc" } },
    select: { number: true },
  });
  if (!first) return { arrived: 0, delivered: 0 };
  const byState = await prisma.delivery.groupBy({
    by: "state",
    where: {
      routeId,
      // Every state by name, because the index has the state before the number.
      state: { in: Object.values(DeliveryState) },
      number: { gte: first.number },
    },
    _count: true,
  });
  return {
    arrived: byState.reduce((sum, { _count }) => sum + _count, 0),
    delivered: byState.find(({ state }) => state === "delivered")?._count ?? 0,
  };
}

/** Whether one that was held when the pause ended still has no reply since. */
async function isHeldGoingOut(
  prisma: PrismaClient,
  { id, heldUpTo, pauseEndedAt }: Route,
) {
  const [found] = await prisma.$queryRaw<{ isGoingOut: boolean }[]>`
    select exists (
      select from "Delivery" delivery
      where "routeId" = ${id}::uuid and state = 'waiting' and number <= ${heldUpTo}
        -- One that was re-sent after the pause ended was not held.
        and ("resentAt"[cardinality("resentAt")] > ${pauseEndedAt}) is not true
        and ("triesLeft" = ${rules.triesPerDelivery}
          -- Its first try since the pause is on its way.
          or "triesLeft" = ${rules.triesPerDelivery - 1}
            and exists (select from "Try" where "deliveryId" = delivery.id and outcome is null))
    ) as "isGoingOut"`;
  return found?.isGoingOut ?? false;
}

function findLastReply(prisma: PrismaClient, routeId: string) {
  return prisma.try.findFirst({
    where: { routeId, finishedAt: { not: null } },
    orderBy: { finishedAt: "desc" },
    select: {
      finishedAt: true,
      outcome: true,
      replyCode: true,
      reason: true,
      replyText: true,
    },
  });
}
