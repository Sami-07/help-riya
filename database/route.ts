import { randomUUID } from "node:crypto";
import { fromPrisma, type PgBoss } from "pg-boss";
import type { Prisma, Route } from "./generated/client.ts";
import { DELIVERY_QUEUE, type RouteJob } from "./queue.ts";
import { rules } from "./rules.ts";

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

export async function queueRouteJob(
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

/** Puts a route back to sending. The caller sees to it that the held deliveries go out. */
export async function endPause(tx: Transaction, routeId: string) {
  const where = { id: routeId };
  await tx.route.update({
    where,
    data: {
      state: "sending",
      failuresInARow: 0,
      firstFailedAt: null,
      pausedAt: null,
      lastCheckedNumber: null,
      checkingStoppedAt: null,
      checkingSince: null,
    },
  });
  // Read after that save: a delivery whose job came up meanwhile is waiting for the route, so it is held as well.
  const newest = await tx.delivery.findFirst({
    where: { routeId, state: "waiting" },
    orderBy: { number: "desc" },
    select: { number: true },
  });
  return tx.route.update({
    where,
    data: { heldUpTo: newest?.number ?? null },
  });
}

export function secondsChecked({ checkingSince, pausedAt }: Route) {
  const since = checkingSince ?? pausedAt;
  return since ? (Date.now() - since.getTime()) / 1000 : 0;
}

export function secondsBetweenChecks(route: Route) {
  return secondsChecked(route) < rules.laterChecksAfterSeconds
    ? rules.secondsBetweenChecks
    : rules.secondsBetweenLaterChecks;
}

/** The try of the last check of a paused route, while its reply is not here. */
export async function findOpenCheck(
  prisma: Transaction,
  { lastCheckedNumber }: Route,
) {
  if (lastCheckedNumber === null) return null;
  return prisma.try.findFirst({
    where: {
      delivery: { number: lastCheckedNumber },
      kind: "check",
      outcome: null,
    },
    select: { deliveryId: true },
  });
}
