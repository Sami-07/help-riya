import { randomUUID } from "node:crypto";
import type { Outage, Prisma, Route } from "database/client";
import { outageMessageId } from "database/message";
import { endOutageIfOver } from "database/outage";
import { DELIVERY_QUEUE, type DeliveryJob } from "database/queue";
import { queueRouteJob, secondsBetweenChecks } from "database/route";
import { rules } from "database/rules";
import { fromPrisma, type PgBoss } from "pg-boss";
import { findRecovery } from "./recovery.ts";

type Transaction = Prisma.TransactionClient;

/** pg-boss puts jobs back for a moment, and a job can wait for the route's lock, so a newer one may come up first. */
export async function giveJobToOldest(
  tx: Transaction,
  routeId: string,
  jobId: string,
) {
  // With another condition on `newer`, or `oldest` by number alone or below `newer`, Postgres may read far too many rows.
  await tx.$executeRaw`
    with newer as materialized (
      select id, number, "jobId", "nextTryAt" from "Delivery" where "jobId" = ${jobId}::uuid and state = 'waiting'
    )
    update "Delivery" delivery
    set "jobId" = case delivery.id when newer.id then oldest."jobId" else newer."jobId" end
    from newer, (
      select id, number, "jobId" from "Delivery"
      where "routeId" between ${routeId}::uuid and ${routeId}::uuid and state = 'waiting' and "nextTryAt" <= ${new Date()}
      order by "routeId", number
      limit 1
    ) oldest
    where newer."nextTryAt" is not null and oldest.number < newer.number and delivery.id in (newer.id, oldest.id)`;
}

export async function queueDelivery(
  tx: Transaction,
  boss: PgBoss,
  delivery: { id: string; number: number; appId: string },
  triesLeft: number,
  at: Date,
) {
  const jobId = randomUUID();
  await tx.delivery.update({
    where: { id: delivery.id },
    data: {
      jobId,
      triesLeft,
      nextTryAt: at,
    },
  });
  await boss.send(
    DELIVERY_QUEUE,
    { deliveryId: delivery.id } satisfies DeliveryJob,
    {
      id: jobId,
      group: { id: delivery.appId },
      // pg-boss takes the highest priority first, so the oldest delivery goes out first.
      priority: -delivery.number,
      startAfter: at,
      db: fromPrisma(tx),
    },
  );
}

/** A held delivery has no job. The catch-up gives it one. From here on it is one that waited in the route's outage. */
export async function hold(
  tx: Transaction,
  deliveryId: string,
  { outageId }: Route,
) {
  await tx.delivery.update({
    where: { id: deliveryId },
    data: {
      jobId: null,
      nextTryAt: null,
      // Held by the owner's pause, it can still belong to an outage that its route has left.
      ...(outageId && { outageId }),
    },
  });
}

/** For a delivery that was on its way when the owner turned its route off. The others became Not sent at that moment. */
export async function markNotSent(
  tx: Transaction,
  deliveryId: string,
  { turnedOffAt }: Route,
) {
  const { outageId } = await tx.delivery.update({
    where: { id: deliveryId },
    data: {
      state: "not_sent",
      finishedAt: turnedOffAt,
      jobId: null,
      nextTryAt: null,
    },
  });
  await endOutageIfOver(tx, outageId);
}

/**
 * Opens an outage of the app, or joins the open one. Deliveries that still have a job are held when their job comes up,
 * however many there are.
 */
export async function pause(
  tx: Transaction,
  boss: PgBoss,
  route: Route,
  failuresInARow: number,
  firstFailedAt: Date,
  askedToWaitUntil: Date | null,
) {
  // The next step of a catch-up that this pause ends.
  if (route.jobId)
    await boss.deleteJob(DELIVERY_QUEUE, route.jobId, { db: fromPrisma(tx) });
  const pausedAt = new Date();
  const outage = await openOrJoinOutage(tx, route, firstFailedAt, pausedAt);
  const paused = await tx.route.update({
    where: { id: route.id },
    data: {
      state: "paused",
      failuresInARow,
      firstFailedAt,
      outageId: outage.id,
      pausedAt,
      pauseNumber: { increment: 1 },
      lastCheckedNumber: null,
      checkingSince: null,
    },
  });
  await tx.routePause.create({
    data: {
      routeId: route.id,
      outageId: outage.id,
      firstFailedAt,
      startedAt: pausedAt,
    },
  });
  await queueCheck(tx, boss, paused, pausedAt, askedToWaitUntil);
  return paused;
}

async function openOrJoinOutage(
  tx: Transaction,
  { id, appId }: Route,
  firstFailedAt: Date,
  pausedAt: Date,
) {
  // Waits for a save that is ending the open outage, so that its end is seen below.
  await tx.$queryRaw`select id from "Outage" where "appId" = ${appId}::uuid and "endedAt" is null for no key update`;
  const open = { appId, endedAt: null };
  const joined =
    (await tx.outage.findFirst({ where: open })) ??
    (await goOnWithLast(tx, id, appId));
  if (joined)
    return (await startsWaitAgain(tx, id, joined))
      ? tx.outage.update({
          where: { id: joined.id },
          data: { waitsFrom: pausedAt },
        })
      : joined;

  const { _max: last } = await tx.outage.aggregate({
    where: { appId },
    _max: { endedAt: true },
  });
  const lastEndedAt = last.endedAt ?? new Date(0);
  // On another route, a failure of an event that is Stuck or was re-sent since, or from before the app took a later one,
  // is the event's own.
  const [earliest] = await tx.$queryRaw<{ startedAt: Date | null }[]>`
    select min(failed."startedAt") as "startedAt"
    from "Route" route
    join "Delivery" delivery on delivery."routeId" = route.id and delivery.state in ('waiting', 'stuck')
    join "Try" failed on failed."deliveryId" = delivery.id and failed.outcome = 'failure'
    where route."appId" = ${appId}::uuid and route."isOn"
      and failed."startedAt" >= greatest(route."firstFailedAt", ${lastEndedAt})
      and route."firstFailedAt" is not null
      and (route.id = ${id}::uuid or delivery.state = 'waiting'
        and failed.resend = coalesce(cardinality(delivery."resentAt"), 0) and not exists (
        select from "Route" other join "Try" taken on taken."routeId" = other.id
        where other."appId" = ${appId}::uuid and taken.outcome = 'success' and taken."finishedAt" > failed."startedAt"
      ))`;
  const failures = [firstFailedAt, earliest?.startedAt ?? firstFailedAt]
    .map(Number)
    .filter((at) => at >= Number(lastEndedAt));
  const startedAt =
    failures.length > 0 ? new Date(Math.min(...failures)) : lastEndedAt;
  // Two routes of an app can be paused at the same moment. The second waits here for the outage that the first opens.
  await tx.$executeRaw`
    insert into "Outage" (id, "appId", "startedAt", "pausedAt", "waitsFrom")
    values (gen_random_uuid(), ${appId}::uuid, ${startedAt}, ${pausedAt}, ${pausedAt})
    on conflict ("appId") where "endedAt" is null do update set "appId" = excluded."appId"`;
  return tx.outage.findFirstOrThrow({ where: open });
}

/**
 * An outage whose owner was told that the app is failing goes on when all that waited got stuck and the app fails again
 * before it took any event but those that the owner re-sent. As a new one it would send a second "failing" with only one
 * "working again" for both. One that ended over a day ago, or before events of this sender got through, is a story of its
 * own.
 */
async function goOnWithLast(tx: Transaction, routeId: string, appId: string) {
  const aDayAgo = new Date(Date.now() - rules.secondsBetweenReminders * 1000);
  const last = await tx.outage.findFirst({
    where: { appId, endedAt: { gt: aDayAgo } },
    orderBy: { endedAt: "desc" },
    include: { messages: { select: { kind: true } } },
  });
  const told = last?.messages.map(({ kind }) => kind) ?? [];
  if (
    !last?.endedAt ||
    told.includes("working_again") ||
    !(told.includes("failing") || told.includes("stopped_trying"))
  )
    return null;
  const { recoveredAt, isGivenUp } = await findRecovery(tx, last);
  const takenSince = await tx.try.findFirst({
    where: {
      routeId,
      outcome: "success",
      resend: 0,
      startedAt: { gt: last.endedAt },
    },
    select: { id: true },
  });
  if (recoveredAt || isGivenUp || takenSince) return null;
  return tx.outage.update({ where: { id: last.id }, data: { endedAt: null } });
}

/**
 * After a Resume the time before it does not count. And an app that took events since has not been failing all the
 * time, unless its owner was told that it is: those messages go on until the outage is over.
 */
async function startsWaitAgain(
  tx: Transaction,
  routeId: string,
  outage: Outage,
) {
  if (!outage.waitsFrom) return true;
  const itsRun = { outageId: outage.id };
  const waited = { OR: [itsRun, { earlierRuns: { some: itsRun } }] };
  // One that was on its way when the app was paused says nothing about the time since.
  const isTaken = {
    outcome: "success",
    startedAt: { gt: outage.waitsFrom },
  } as const;
  const firstPause = await tx.routePause.findFirst({
    where: { routeId, ...itsRun },
    orderBy: { startedAt: "asc" },
  });
  // After a Resume the app can take new events of this sender first. Those of the others say nothing about it, nor do
  // those from before this one began to fail.
  const taken =
    (firstPause &&
      (await tx.try.findFirst({
        where: {
          routeId,
          ...isTaken,
          AND: { startedAt: { gt: firstPause.startedAt } },
        },
        select: { id: true },
      }))) ??
    (await tx.delivery.findFirst({
      where: { ...waited, tries: { some: isTaken } },
      select: { id: true },
    }));
  const pausedToo = await tx.route.count({
    where: { outageId: outage.id, state: "paused", id: { not: routeId } },
  });
  const told = await tx.message.count({
    where: {
      id: {
        in: [
          outageMessageId("failing", outage),
          outageMessageId("stopped_trying", outage),
        ],
      },
    },
  });
  return taken !== null && pausedToo === 0 && told === 0;
}

/** The time to the next check is counted from the start of the last one, not from its reply. */
export async function queueCheck(
  tx: Transaction,
  boss: PgBoss,
  route: Route,
  lastAt: Date,
  askedToWaitUntil: Date | null,
) {
  const usualAt = await saveWait(tx, route, lastAt, askedToWaitUntil);
  const afterSeconds = (usualAt.getTime() - Date.now()) / 1000;
  await queueRouteJob(tx, boss, route, {}, afterSeconds);
}

/** Only a wait that is longer than usual is saved, because the pages tell it as the time of the next check. */
export async function saveWait(
  tx: Transaction,
  route: Route,
  lastAt: Date,
  askedToWaitUntil: Date | null,
) {
  const usualAt = new Date(
    lastAt.getTime() + secondsBetweenChecks(route) * 1000,
  );
  const isLonger = Number(askedToWaitUntil) > usualAt.getTime();
  await tx.route.update({
    where: { id: route.id },
    data: { askedToWaitUntil: isLonger ? askedToWaitUntil : null },
  });
  return usualAt;
}
