import { randomUUID } from "node:crypto";
import type { Prisma, Route } from "database/client";
import {
  DELIVERY_QUEUE,
  type DeliveryJob,
  type RouteJob,
} from "database/queue";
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
  await tx.$queryRaw`select id from "Route" where id = ${routeId}::uuid for no key update`;
  return tx.route.findUniqueOrThrow({ where: { id: routeId } });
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

/** A held delivery has no job. The catch-up gives it one. */
export async function hold(tx: Transaction, deliveryId: string) {
  await tx.delivery.update({
    where: { id: deliveryId },
    data: { jobId: null, nextTryAt: null },
  });
}

/** Deliveries that still have a job are held when their job comes up, however many there are. */
export async function pause(
  tx: Transaction,
  boss: PgBoss,
  route: Route,
  failuresInARow: number,
) {
  // The next step of a catch-up that this pause ends.
  if (route.jobId)
    await boss.deleteJob(DELIVERY_QUEUE, route.jobId, { db: fromPrisma(tx) });
  const pausedAt = new Date();
  const paused = await tx.route.update({
    where: { id: route.id },
    data: {
      state: "paused",
      failuresInARow,
      pausedAt,
      pauseNumber: { increment: 1 },
      lastCheckedNumber: null,
    },
  });
  await queueCheck(tx, boss, paused, pausedAt);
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
  await tx.route.update({
    where: { id: route.id },
    data: {
      state: "sending",
      failuresInARow: 0,
      pausedAt: null,
      lastCheckedNumber: null,
      checkingStoppedAt: null,
    },
  });
  await catchUp(tx, boss, route, 0);
}

/**
 * Gives the held deliveries after this number a job and a fresh 5 tries. When there are more than fit in one save, a
 * job for the next step goes ahead of the ones that were made here.
 */
export async function catchUp(
  tx: Transaction,
  boss: PgBoss,
  route: Route,
  after: number,
) {
  // One that was never tried and still has its job is left as it is. So is one that is on its way.
  const queued = await tx.$queryRaw<
    { id: string; number: number; jobId: string; oldJobId: string | null }[]
  >`
    with held as (
      select id, "jobId" as "oldJobId", gen_random_uuid() as "newJobId"
      from "Delivery" delivery
      where "routeId" = ${route.id}::uuid and state = 'waiting' and number > ${after}
        and ("jobId" is null or "triesLeft" < ${rules.triesPerDelivery})
        and not exists (select from "Try" where "deliveryId" = delivery.id and outcome is null)
      order by number
      limit ${rules.deliveriesPerCatchUpStep}
    )
    update "Delivery" delivery
    set "jobId" = "newJobId", "triesLeft" = ${rules.triesPerDelivery}, "nextTryAt" = ${new Date()}
    from held where delivery.id = held.id
    returning delivery.id, delivery.number, delivery."jobId", "oldJobId"`;

  const db = fromPrisma(tx);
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

  if (queued.length < rules.deliveriesPerCatchUpStep) {
    await tx.route.update({ where: { id: route.id }, data: { jobId: null } });
    return;
  }
  const catchUpAfter = Math.max(...queued.map(({ number }) => number));
  await queueRouteJob(tx, boss, route, { catchUpAfter }, 0);
}

export function secondsPaused({ pausedAt }: Route) {
  return pausedAt ? (Date.now() - pausedAt.getTime()) / 1000 : 0;
}
