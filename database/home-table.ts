import type { Outage, PrismaClient, TryOutcome } from "./generated/client.ts";
import { findOutages, findResendable } from "./outage.ts";

const DAY_MS = 86_400_000;

type Stretch = { startedAt: Date; endedAt: Date | null };
type Pause = Stretch & {
  outageId: string;
  outage: Pick<Outage, "startedAt" | "pausedAt" | "failingSince" | "waitsFrom">;
};

/** Each app of the account with one row for each sender that goes to it: how its last 24 hours went. */
export async function findHomeTable(prisma: PrismaClient, accountId: string) {
  const to = new Date(Date.now());
  const from = new Date(to.getTime() - DAY_MS);
  const inTheDay = { OR: [{ endedAt: null }, { endedAt: { gt: from } }] };
  const stretch = { startedAt: true, endedAt: true };
  const [apps, outages, counts, lastReplies] = await Promise.all([
    prisma.app.findMany({
      where: { accountId },
      orderBy: { id: "asc" },
      select: {
        id: true,
        name: true,
        kind: true,
        url: true,
        pausedByOwnerAt: true,
        ownerPauses: { where: inTheDay, select: stretch },
        outages: { where: { endedAt: null }, select: { failingSince: true } },
        routes: {
          where: { isOn: true },
          orderBy: { senderId: "asc" },
          select: {
            id: true,
            state: true,
            pauses: {
              where: inTheDay,
              select: {
                ...stretch,
                outageId: true,
                outage: {
                  select: {
                    startedAt: true,
                    pausedAt: true,
                    failingSince: true,
                    waitsFrom: true,
                  },
                },
              },
            },
            sender: { select: { id: true, kind: true, name: true } },
          },
        },
      },
    }),
    findOutagesWithStuck(prisma, accountId),
    countDeliveries(prisma, accountId, from),
    findLastReplies(prisma, accountId),
  ]);
  return {
    from,
    to,
    apps: apps.map(
      ({ routes, outages: [open], pausedByOwnerAt, ownerPauses, ...app }) => {
        const isFailing = routes.some(({ state }) => state === "paused");
        const rows = routes.map(({ id: routeId, sender, pauses }) => {
          const {
            arrived = 0,
            delivered = 0,
            waiting = 0,
            stuck = 0,
          } = counts.find((one) => one.routeId === routeId) ?? {};
          return {
            sender,
            parts: partsOf(pauses, ownerPauses, from),
            arrived,
            delivered,
            waiting,
            stuck,
            /** The newest one, also when it is older than the 24 hours. */
            lastReply: lastReplies.get(routeId) ?? null,
          };
        });
        const marked = new Set(
          rows.flatMap(({ parts }) =>
            parts.flatMap((part) =>
              part.kind === "failing" ? [part.outageId] : [],
            ),
          ),
        );
        return {
          ...app,
          state: pausedByOwnerAt
            ? ("paused_by_owner" as const)
            : isFailing
              ? ("failing" as const)
              : ("working" as const),
          since:
            pausedByOwnerAt ??
            (isFailing ? (open?.failingSince ?? null) : null),
          /** Each failure that has a mark on a bar, the oldest first, and what became of the events that waited in it. */
          failures: outages
            .filter(({ id }) => marked.has(id))
            .map(({ id, overAt, pausesEndedAt, ...outage }) => ({
              outageId: id,
              startedAt: outage.startedAt,
              /** Nothing is sent while its owner has the app paused, so it does not go on failing then. */
              endedAt: overAt ?? pausesEndedAt ?? pausedByOwnerAt,
              waited: outage.waited,
              delivered: outage.delivered,
              waiting: outage.waiting,
              stuck: outage.stuck,
              stillStuck: outage.stillStuck,
            }))
            .toReversed(),
          rows,
        };
      },
    ),
  };
}

/** What the bar draws over the green, the oldest first. No two of them overlap. */
function partsOf(pauses: Pause[], ownerPauses: Stretch[], from: Date) {
  const failing = pauses
    .map(({ outageId, outage, endedAt, ...pause }) => {
      const isAt = (at: Date | null) =>
        at?.getTime() === pause.startedAt.getTime();
      // Home and the app's page tell a failure from its first failed try on. The outage has that time for the pause that
      // opened it and for the one that started its wait again.
      const startedAt = isAt(outage.pausedAt)
        ? outage.startedAt
        : isAt(outage.waitsFrom)
          ? outage.failingSince
          : pause.startedAt;
      // Nothing is sent from then on, so nothing fails. Resume ends both pauses.
      const byOwner = ownerPauses.find(
        (one) =>
          (!endedAt || one.startedAt < endedAt) &&
          (!one.endedAt || one.endedAt > startedAt),
      );
      return { outageId, startedAt, endedAt: byOwner?.startedAt ?? endedAt };
    })
    .filter(
      ({ startedAt, endedAt }) =>
        !endedAt || (endedAt > startedAt && endedAt > from),
    );
  return [
    ...failing.map((part) => ({ kind: "failing" as const, ...part })),
    ...ownerPauses.map((part) => ({
      kind: "paused_by_owner" as const,
      ...part,
    })),
  ].toSorted(
    (one, other) => one.startedAt.getTime() - other.startedAt.getTime(),
  );
}

async function findOutagesWithStuck(prisma: PrismaClient, accountId: string) {
  const outages = await findOutages(prisma, accountId);
  const resendable = await findResendable(
    prisma,
    outages.filter(({ stuck }) => stuck > 0).map(({ id }) => id),
  );
  return outages.map((outage) => ({
    ...outage,
    /** The record of an outage stays, so this tells whether its Stuck events still need her. */
    stillStuck: resendable.filter(({ outageId }) => outageId === outage.id)
      .length,
  }));
}

function countDeliveries(prisma: PrismaClient, accountId: string, from: Date) {
  // Without "offset 0" Postgres may read every delivery there is, instead of looking up those of each event in the index.
  return prisma.$queryRaw<
    {
      routeId: string;
      arrived: number;
      delivered: number;
      waiting: number;
      stuck: number;
    }[]
  >`
    select delivery."routeId", count(*)::int as arrived,
      count(*) filter (where delivery.state = 'delivered')::int as delivered,
      count(*) filter (where delivery.state = 'waiting')::int as waiting,
      count(*) filter (where delivery.state = 'stuck')::int as stuck
    from "Event" event
    cross join lateral (
      select "routeId", state from "Delivery" where "eventId" = event.id and state <> 'not_sent' offset 0
    ) delivery
    where event."accountId" = ${accountId}::uuid and event."receivedAt" >= ${from}
    group by delivery."routeId"`;
}

async function findLastReplies(prisma: PrismaClient, accountId: string) {
  const replies = await prisma.$queryRaw<
    {
      routeId: string;
      finishedAt: Date;
      outcome: TryOutcome;
      replyCode: number | null;
      reason: string | null;
    }[]
  >`
    select reply.*
    from "App" app join "Route" route on route."appId" = app.id
    cross join lateral (
      select "routeId", "finishedAt", outcome, "replyCode", reason from "Try"
      where "routeId" = route.id and "finishedAt" is not null
      order by "finishedAt" desc
      limit 1
    ) reply
    where app."accountId" = ${accountId}::uuid and route."isOn"`;
  return new Map(replies.map(({ routeId, ...reply }) => [routeId, reply]));
}
