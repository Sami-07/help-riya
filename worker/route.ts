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
  const pausedAt = new Date();
  await tx.route.update({
    where: { id: route.id },
    data: {
      state: "paused",
      failuresInARow,
      pausedAt,
      pauseNumber: { increment: 1 },
      lastCheckedNumber: null,
    },
  });
  await queueCheck(tx, boss, route, pausedAt);
}

/** One check a minute, counted from the start of the last one and not from its reply. */
export async function queueCheck(
  tx: Transaction,
  boss: PgBoss,
  route: Route,
  lastAt: Date,
) {
  const jobId = randomUUID();
  await tx.route.update({ where: { id: route.id }, data: { jobId } });
  await boss.send(DELIVERY_QUEUE, { routeId: route.id } satisfies RouteJob, {
    id: jobId,
    group: { id: route.appId },
    priority: AHEAD_OF_DELIVERIES,
    startAfter:
      rules.secondsBetweenChecks - (Date.now() - lastAt.getTime()) / 1000,
    db: fromPrisma(tx),
  });
}
