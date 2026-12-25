import { randomUUID } from "node:crypto";
import type { Prisma, Route } from "database/client";
import {
  DELIVERY_QUEUE,
  type DeliveryJob,
  type RouteJob,
} from "database/queue";
import { endOutageIfOver } from "database/outage";
import { rules } from "database/rules";
import { fromPrisma, type PgBoss } from "pg-boss";

type Transaction = Prisma.TransactionClient;

// Every delivery's job has the priority of its number, below 0, so this goes ahead of them all.
const AHEAD_OF_DELIVERIES = 1;

/**
 * Every step that changes a route starts with this, so that two replies cannot both be the third failure. "No key"
 * lets the receiver go on saving deliveries of the route.
 */
export async function lockRoute(tx: Transaction, routeId: string) {
  const [route] = await tx.$queryRaw<
    Route[]
  >`select * from "Route" where id = ${routeId}::uuid for no key update`;
  if (!route) throw new Error("There is no route");
  return route;
}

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
  afterSeconds: number,
) {
  const jobId = randomUUID();
  await tx.delivery.update({
    where: { id: delivery.id },
    data: {
      jobId,
      triesLeft,
      nextTryAt: new Date(Date.now() + afterSeconds * 1000),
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
      startAfter: afterSeconds,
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
    data: { jobId: null, nextTryAt: null, outageId },
  });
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
    },
  });
  await queueCheck(tx, boss, paused, pausedAt);
  return paused;
}

async function openOrJoinOutage(
  tx: Transaction,
  { appId }: Route,
  firstFailedAt: Date,
  pausedAt: Date,
) {
  // Waits for a save that is ending the open outage, so that its end is seen below.
  await tx.$queryRaw`select id from "Outage" where "appId" = ${appId}::uuid and "endedAt" is null for no key update`;
  const open = { appId, endedAt: null };
  const joined = await tx.outage.findFirst({ where: open });
  if (joined) return joined;

  const { _max: last } = await tx.outage.aggregate({
    where: { appId },
    _max: { endedAt: true },
  });
  const lastEndedAt = last.endedAt ?? new Date(0);
  // Another route may have started failing earlier. A failure is the event's own, and says nothing about the app, when
  // that event is Stuck by now or when the app has taken another event since.
  const [earliest] = await tx.$queryRaw<{ startedAt: Date | null }[]>`
    select min(failed."startedAt") as "startedAt"
    from "Route" route
    join "Delivery" delivery on delivery."routeId" = route.id and delivery.state = 'waiting'
    join "Try" failed on failed."deliveryId" = delivery.id and failed.outcome = 'failure'
    where route."appId" = ${appId}::uuid and route."isOn"
      and failed."startedAt" >= greatest(route."firstFailedAt", ${lastEndedAt})
      and route."firstFailedAt" is not null
      and not exists (
        select from "Route" other join "Delivery" taken on taken."routeId" = other.id
        where other."appId" = ${appId}::uuid and taken.state = 'delivered' and taken."finishedAt" > failed."startedAt"
      )`;
  const failures = [firstFailedAt, earliest?.startedAt ?? firstFailedAt]
    .map(Number)
    .filter((at) => at >= Number(lastEndedAt));
  const startedAt =
    failures.length > 0 ? new Date(Math.min(...failures)) : lastEndedAt;
  // Two routes of an app can be paused at the same moment. The second waits here for the outage that the first opens.
  await tx.$executeRaw`
    insert into "Outage" (id, "appId", "startedAt", "pausedAt")
    values (gen_random_uuid(), ${appId}::uuid, ${startedAt}, ${pausedAt})
    on conflict ("appId") where "endedAt" is null do update set "appId" = excluded."appId"`;
  return tx.outage.findFirstOrThrow({ where: open });
}

/** The time to the next check is counted from the start of the last one, not from its reply. */
export async function queueCheck(
  tx: Transaction,
  boss: PgBoss,
  route: Route,
  lastAt: Date,
) {
  const seconds =
    secondsPaused(route) < rules.laterChecksAfterSeconds
      ? rules.secondsBetweenChecks
      : rules.secondsBetweenLaterChecks;
  await queueRouteJob(
    tx,
    boss,
    route,
    {},
    seconds - (Date.now() - lastAt.getTime()) / 1000,
  );
}

async function queueRouteJob(
  tx: Transaction,
  boss: PgBoss,
  route: Route,
  step: Omit<RouteJob, "routeId">,
  afterSeconds: number,
) {
  const jobId = randomUUID();
  await tx.route.update({ where: { id: route.id }, data: { jobId } });
  await boss.send(
    DELIVERY_QUEUE,
    { routeId: route.id, ...step } satisfies RouteJob,
    {
      id: jobId,
      group: { id: route.appId },
      priority: AHEAD_OF_DELIVERIES,
      startAfter: afterSeconds,
      db: fromPrisma(tx),
    },
  );
}

export async function resume(tx: Transaction, boss: PgBoss, route: Route) {
  const where = { id: route.id };
  await tx.route.update({
    where,
    data: {
      state: "sending",
      failuresInARow: 0,
      firstFailedAt: null,
      pausedAt: null,
      lastCheckedNumber: null,
      checkingStoppedAt: null,
    },
  });
  // Read after that save: a delivery whose job came up meanwhile is waiting for the route, so it is held as well.
  const newest = await tx.delivery.findFirst({
    where: { routeId: route.id, state: "waiting" },
    orderBy: { number: "desc" },
    select: { number: true },
  });
  const sending = await tx.route.update({
    where,
    data: { heldUpTo: newest?.number ?? null },
  });
  await catchUp(tx, boss, sending, 0);
}

/**
 * Gives the deliveries after this number that were held when the pause ended a job and a fresh 5 tries. When there are
 * more than fit in one save, a job for the next step goes ahead of the ones that were made here.
 */
export async function catchUp(
  tx: Transaction,
  boss: PgBoss,
  route: Route,
  after: number,
) {
  // One that was never tried and still has its job keeps that job. One that is on its way is left as it is.
  const held = await tx.$queryRaw<
    { id: string; number: number; jobId: string; oldJobId: string | null }[]
  >`
    with held as (
      select id, "jobId" as "oldJobId",
        case when "triesLeft" = ${rules.triesPerDelivery} then "jobId" end as "keptJobId"
      from "Delivery" delivery
      where "routeId" = ${route.id}::uuid and state = 'waiting' and number > ${after} and number <= ${route.heldUpTo ?? 0}
        and not exists (select from "Try" where "deliveryId" = delivery.id and outcome is null)
      order by number
      limit ${rules.deliveriesPerCatchUpStep}
    )
    update "Delivery" delivery
    set "jobId" = coalesce("keptJobId", gen_random_uuid()), "triesLeft" = ${rules.triesPerDelivery},
      "nextTryAt" = ${new Date()}, "outageId" = ${route.outageId}::uuid
    from held where delivery.id = held.id
    returning delivery.id, delivery.number, delivery."jobId", "oldJobId"`;

  const db = fromPrisma(tx);
  const queued = held.filter(({ jobId, oldJobId }) => jobId !== oldJobId);
  const oldJobs = queued.flatMap(({ oldJobId }) => oldJobId ?? []);
  if (oldJobs.length > 0) await boss.deleteJob(DELIVERY_QUEUE, oldJobs, { db });
  await boss.insert(
    DELIVERY_QUEUE,
    queued.map((delivery) => ({
      id: delivery.jobId,
      data: { deliveryId: delivery.id } satisfies DeliveryJob,
      group: { id: route.appId },
      priority: -delivery.number,
    })),
    { db },
  );

  if (held.length < rules.deliveriesPerCatchUpStep) {
    await tx.route.update({
      where: { id: route.id },
      data: { jobId: null, outageId: null },
    });
    await endOutageIfOver(tx, route.outageId);
    return;
  }
  const catchUpAfter = Math.max(...held.map(({ number }) => number));
  await queueRouteJob(tx, boss, route, { catchUpAfter }, 0);
}

export function secondsPaused({ pausedAt }: Route) {
  return pausedAt ? (Date.now() - pausedAt.getTime()) / 1000 : 0;
}
