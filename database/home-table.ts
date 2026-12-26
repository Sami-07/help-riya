import { findAppsWithFailedTry } from "./app.ts";
import type { PrismaClient, TryOutcome } from "./generated/client.ts";
import { countStillStuck, findOutages, latest } from "./outage.ts";

const DAY_MS = 86_400_000;

type Stretch = { startedAt: Date; endedAt: Date | null };
type Pause = Stretch & {
  outageId: string;
  firstFailedAt: Date;
};

/** Each app of the account with one row for each sender that goes to it: how its last 24 hours went. */
export async function findHomeTable(prisma: PrismaClient, accountId: string) {
  const to = new Date(Date.now());
  const from = new Date(to.getTime() - DAY_MS);
  const inTheDay = { OR: [{ endedAt: null }, { endedAt: { gt: from } }] };
  const stretch = { startedAt: true, endedAt: true };
  const [apps, outages, counts, replies, stuck, failed] = await Promise.all([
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
        outages: {
          where: { endedAt: null },
          select: { id: true, startedAt: true },
        },
        routes: {
          where: { isOn: true },
          orderBy: { senderId: "asc" },
          select: {
            id: true,
            state: true,
            createdAt: true,
            offs: { where: { endedAt: { gt: from } }, select: stretch },
            pauses: {
              where: inTheDay,
              select: {
                ...stretch,
                outageId: true,
                firstFailedAt: true,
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
    prisma.delivery.groupBy({
      by: "appId",
      where: { state: "stuck", app: { accountId } },
    }),
    findAppsWithFailedTry(prisma, accountId, from),
  ]);
  return {
    from,
    to,
    apps: apps.map(
      ({ routes, outages: [open], pausedByOwnerAt, ownerPauses, ...app }) => {
        const isFailing = routes.some(({ state }) => state === "paused");
        const rows = routes.map(({ id: routeId, sender, ...route }) => {
          const {
            arrived = 0,
            delivered = 0,
            waiting = 0,
            stuck = 0,
          } = counts.find((one) => one.routeId === routeId) ?? {};
          return {
            sender,
            parts: partsOf(route, ownerPauses, from),
            arrived,
            delivered,
            waiting,
            stuck,
            /** The newest one, also when it is older than the 24 hours. */
            lastReply: replies.get(routeId) ?? null,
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
          /** Also one from a sender that is off, which has no row. */
          hasStuck: stuck.some(({ appId }) => appId === app.id),
          /** In these 24 hours, also from a sender that is off. */
          hasFailedTry: failed.has(app.id),
          state: pausedByOwnerAt
            ? ("paused_by_owner" as const)
            : isFailing
              ? ("failing" as const)
              : ("working" as const),
          /** Whether its open outage is told as rate limited and not as failing. */
          isRateLimited: outages.some(
            ({ id, isRateLimited }) => id === open?.id && isRateLimited,
          ),
          since:
            pausedByOwnerAt ??
            (isFailing
              ? (open?.startedAt ?? null)
              : latest([
                  ...outages
                    .filter(({ appId }) => appId === app.id)
                    .map(({ overAt }) => overAt),
                  ...ownerPauses.map(({ endedAt }) => endedAt),
                ])),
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
          ownerPauses,
          rows,
        };
      },
    ),
  };
}

/** What the bar draws over the green, the oldest first. No two of them overlap. */
function partsOf(
  {
    createdAt,
    offs,
    pauses,
  }: { createdAt: Date; offs: Stretch[]; pauses: Pause[] },
  ownerPauses: Stretch[],
  from: Date,
) {
  const grey = [
    ...(createdAt > from
      ? [{ kind: "not_set_up" as const, startedAt: from, endedAt: createdAt }]
      : []),
    ...offs.map((part) => ({ kind: "off" as const, ...part })),
  ];
  const failing = pauses
    .map(({ outageId, firstFailedAt: startedAt, endedAt }) => {
      // Nothing is sent from then on, so nothing fails. Resume ends both pauses.
      const byOwner = ownerPauses.find(
        (one) =>
          (!endedAt || one.startedAt < endedAt) &&
          (!one.endedAt || one.endedAt > startedAt),
      );
      return { outageId, startedAt, endedAt: byOwner?.startedAt ?? endedAt };
    })
    .filter(({ startedAt, endedAt }) => !endedAt || endedAt > startedAt);
  return [
    ...grey,
    ...failing.flatMap((part) =>
      outside(grey, { kind: "failing" as const, ...part }),
    ),
    ...ownerPauses.flatMap((part) =>
      outside(grey, { kind: "paused_by_owner" as const, ...part }),
    ),
  ]
    .filter(({ endedAt }) => !endedAt || endedAt > from)
    .toSorted(
      (one, other) => one.startedAt.getTime() - other.startedAt.getTime(),
    );
}

/** What is left of a part when these stretches are cut out of it. */
function outside<Part extends Stretch>(stretches: Stretch[], part: Part) {
  return stretches.reduce(
    (left, { startedAt, endedAt }) =>
      left.flatMap((piece) => [
        ...(piece.startedAt < startedAt
          ? [
              {
                ...piece,
                endedAt:
                  piece.endedAt && piece.endedAt < startedAt
                    ? piece.endedAt
                    : startedAt,
              },
            ]
          : []),
        ...(endedAt && (!piece.endedAt || piece.endedAt > endedAt)
          ? [
              {
                ...piece,
                startedAt:
                  piece.startedAt > endedAt ? piece.startedAt : endedAt,
              },
            ]
          : []),
      ]),
    [part],
  );
}

async function findOutagesWithStuck(prisma: PrismaClient, accountId: string) {
  const outages = await findOutages(prisma, accountId);
  const stillStuck = await countStillStuck(
    prisma,
    outages.filter(({ stuck }) => stuck > 0).map(({ id }) => id),
  );
  return outages.map((outage) => ({
    ...outage,
    /** The record of an outage stays, so this tells whether its Stuck events still need her. */
    stillStuck:
      stillStuck.find(({ outageId }) => outageId === outage.id)?.events ?? 0,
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
