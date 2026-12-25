import type { PrismaClient } from "./generated/client.ts";
import { findOpenCheck, secondsBetweenChecks } from "./route.ts";
import { rules } from "./rules.ts";

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * An app of the account as its page shows it: its state and since when, what is waiting and stuck, the last reply, and
 * the same for each of its routes.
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
  const routes = await Promise.all(
    app.routes.map(async (route) => {
      const isFailing = route.state === "paused";
      const isPaused = isFailing || isPausedByOwner;
      const [waiting, stuck, stillGoingOut, openCheck, reply] =
        await Promise.all([
          prisma.delivery.count({
            where: { routeId: route.id, state: "waiting" },
          }),
          prisma.delivery.count({
            where: { routeId: route.id, state: "stuck" },
          }),
          isPaused || route.heldUpTo === null
            ? 0
            : prisma.delivery.count({
                where: {
                  routeId: route.id,
                  state: "waiting",
                  number: { lte: route.heldUpTo },
                  OR: [
                    { triesLeft: rules.triesPerDelivery },
                    // Its first try since the pause is on its way.
                    {
                      triesLeft: rules.triesPerDelivery - 1,
                      tries: { some: { outcome: null } },
                    },
                  ],
                },
              }),
          findOpenCheck(prisma, route),
          findLastReply(prisma, route.id),
        ]);
      return {
        ...route,
        waiting,
        stuck,
        held: isPaused ? waiting : 0,
        isSendingAgain: stillGoingOut > 0,
        isBeingChecked: openCheck !== null,
        /** How often we check it at this moment, or null when we do not. */
        secondsBetweenChecks:
          isFailing && !isPausedByOwner && route.checkingStoppedAt === null
            ? secondsBetweenChecks(route)
            : null,
        lastReply: reply,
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
      (failing.length > 0 ? (app.outages[0]?.startedAt ?? null) : null),
    waiting: routes.reduce((sum, route) => sum + route.waiting, 0),
    stuck: routes.reduce((sum, route) => sum + route.stuck, 0),
    lastReply,
  };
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
