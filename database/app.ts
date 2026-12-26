import {
  Prisma,
  type PrismaClient,
  type Route,
  type TryOutcome,
} from "./generated/client.ts";
import { findLastOutage } from "./outage.ts";
import { findOpenCheck, secondsBetweenChecks, waitsUntil } from "./route.ts";
import { rules } from "./rules.ts";
import { isRateLimit } from "./words.ts";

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
  const aDayAgo = new Date(Date.now() - DAY_MS);
  const app = await prisma.app.findUnique({
    where: { id: appId, accountId },
    include: {
      routes: {
        orderBy: { id: "asc" },
        include: { sender: { select: { kind: true, name: true } } },
      },
      outages: { where: { endedAt: null } },
      ownerPauses: { orderBy: { startedAt: "desc" }, take: 1 },
    },
  });
  if (!app) return null;
  const [lastOutage, withFailedTry] = await Promise.all([
    findLastOutage(prisma, appId),
    findAppsWithFailedTry(prisma, accountId, aDayAgo, appId),
  ]);
  const isPausedByOwner = app.pausedByOwnerAt !== null;
  const routes = await Promise.all(
    app.routes.map(async (route) => {
      const isFailing = route.state === "paused";
      const isPaused = isFailing || isPausedByOwner;
      const isChecked =
        isFailing && !isPausedByOwner && route.checkingStoppedAt === null;
      const [
        waiting,
        stuck,
        isSendingAgain,
        openCheck,
        reply,
        last24Hours,
        lastFailure,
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
        countArrived(prisma, route.id, aDayAgo),
        isFailing ? findLastReply(prisma, route.id, "failure") : null,
      ]);
      return {
        ...route,
        waiting,
        stuck,
        /** How many events wait for a check, Resume or the owner. Those of a sender that is off are being cleared. */
        held: isPaused && route.isOn ? waiting : 0,
        isSendingAgain,
        isBeingChecked: openCheck !== null,
        /** How often we check it at this moment, or null when we do not. */
        secondsBetweenChecks: isChecked ? secondsBetweenChecks(route) : null,
        /** When we check it next, while that waits longer than usual because the app asked for it. */
        waitsUntil: isChecked ? waitsUntil(route) : null,
        isRateLimited: isRateLimit(lastFailure),
        lastReply: reply,
        last24Hours,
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
  const state = isPausedByOwner
    ? ("paused_by_owner" as const)
    : failing.length > 0
      ? ("failing" as const)
      : ("working" as const);
  const {
    ownerPauses: [ownerPause],
    ...own
  } = app;
  const hasNotAnswered = lastOutage !== null && lastOutage.worksSince === null;
  // An ID begins with the time at which it was made.
  const addedAt = parseInt(appId.replace("-", "").slice(0, 12), 16);
  return {
    ...own,
    routes,
    state,
    /** Whether its last outage is told as rate limited and not as failing. */
    isRateLimited: lastOutage?.isRateLimited ?? false,
    /** Since when it is paused, or fails. After a Resume it counts as failing until it answers. */
    since:
      app.pausedByOwnerAt ??
      (failing.length > 0 || hasNotAnswered
        ? (lastOutage?.startedAt ?? null)
        : null),
    /** Since when it answers: after its last outage or pause, or since it was added. */
    workingSince:
      state === "working" && !hasNotAnswered
        ? new Date(
            Math.max(
              addedAt,
              Number(lastOutage?.worksSince ?? 0),
              Number(ownerPause?.endedAt ?? 0),
            ),
          )
        : null,
    waiting: routes.reduce((sum, route) => sum + route.waiting, 0),
    held: routes.reduce((sum, route) => sum + route.held, 0),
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
      hasFailedTry: withFailedTry.has(app.id),
    },
    lastReply,
  };
}

/** The IDs of the account's apps, or of this one, that had a failed try or an outage since then. */
export async function findAppsWithFailedTry(
  prisma: PrismaClient,
  accountId: string,
  since: Date,
  appId?: string,
) {
  const apps = Prisma.sql`
    select id from "App"
    where "accountId" = ${accountId}::uuid ${appId ? Prisma.sql`and id = ${appId}::uuid` : Prisma.empty}`;
  // Not through Prisma: it sends 'failure' as a parameter, and then Postgres can't use the index of the failures.
  const failed = await prisma.$queryRaw<{ appId: string }[]>`
    select route."appId" from "Route" route
    cross join lateral (
      select from "Try" where "routeId" = route.id and "finishedAt" >= ${since} and outcome = 'failure' limit 1
    ) failed
    where route."appId" in (${apps})
    union
    -- An outage can be from this time with no try in it: we had stopped trying, or the owner had paused the app.
    select "appId" from "Outage" where "appId" in (${apps}) and ("endedAt" is null or "endedAt" >= ${since})`;
  return new Set(failed.map(({ appId }) => appId));
}

/** How many came in, and how many of them are Delivered. */
async function countArrived(
  prisma: PrismaClient,
  routeId: string,
  since: Date,
) {
  // One statement, so that a delivery whose time is just being filled in is counted once.
  const [counted] = await prisma.$queryRaw<
    { arrived: number; delivered: number }[]
  >`
    select count(*)::int as arrived, count(*) filter (where state = 'delivered')::int as delivered
    from (
      select state from "Delivery" where "routeId" = ${routeId}::uuid and "receivedAt" >= ${since}
      union all
      select delivery.state from "Delivery" delivery join "Event" event on event.id = delivery."eventId"
      where delivery."routeId" = ${routeId}::uuid and delivery."receivedAt" is null and event."receivedAt" >= ${since}
    ) delivery`;
  return counted ?? { arrived: 0, delivered: 0 };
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

function findLastReply(
  prisma: PrismaClient,
  routeId: string,
  outcome?: TryOutcome,
) {
  return prisma.try.findFirst({
    where: { routeId, finishedAt: { not: null }, outcome },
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
