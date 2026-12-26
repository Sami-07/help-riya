import { randomUUID } from "node:crypto";
import { fromPrisma, type PgBoss } from "pg-boss";
import type { Prisma, Route } from "./generated/client.ts";
import { endOutageIfOver } from "./outage.ts";
import { DELIVERY_QUEUE, type DeliveryJob, type RouteJob } from "./queue.ts";
import { rules } from "./rules.ts";
import { every, time } from "./words.ts";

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

export async function queueRouteJob(
  tx: Transaction,
  boss: PgBoss,
  route: Route,
  step: Omit<RouteJob, "routeId">,
  startAfter: Date | number,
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
      startAfter,
      db: fromPrisma(tx),
    },
  );
}

/** The only place where a pause ends. */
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
      askedToWaitUntil: null,
    },
  });
  const endedAt = new Date();
  await tx.routePause.updateMany({
    where: { routeId, endedAt: null },
    data: { endedAt },
  });
  // Read after that save: a delivery whose job came up meanwhile is waiting for the route, so it is held as well.
  const newest = await tx.delivery.findFirst({
    where: { routeId, state: "waiting" },
    orderBy: { number: "desc" },
    select: { number: true },
  });
  return tx.route.update({
    where,
    data: { heldUpTo: newest?.number ?? null, pauseEndedAt: endedAt },
  });
}

/** Puts a route back to sending, and starts to send what was held. */
export async function resume(tx: Transaction, boss: PgBoss, routeId: string) {
  await catchUp(tx, boss, await endPause(tx, routeId), 0);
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
  // One that was never tried keeps its job, unless that waits for a time the app asked for. One that is on its way is
  // left as it is.
  const now = new Date();
  const held = await tx.$queryRaw<
    { id: string; number: number; jobId: string; oldJobId: string | null }[]
  >`
    with held as (
      select id, "jobId" as "oldJobId",
        case when "triesLeft" = ${rules.triesPerDelivery} and "nextTryAt" <= ${now} then "jobId" end as "keptJobId"
      from "Delivery" delivery
      where "routeId" = ${route.id}::uuid and state = 'waiting' and number > ${after} and number <= ${route.heldUpTo ?? 0}
        and not exists (select from "Try" where "deliveryId" = delivery.id and outcome is null)
      order by number
      limit ${rules.deliveriesPerCatchUpStep}
    )
    update "Delivery" delivery
    set "jobId" = coalesce("keptJobId", gen_random_uuid()), "triesLeft" = ${rules.triesPerDelivery},
      "nextTryAt" = ${now},
      -- One that was re-sent after the pause ended was not held, however old it is.
      "outageId" = case when "resentAt"[cardinality("resentAt")] > ${route.pauseEndedAt} then "outageId"
        else coalesce(${route.outageId}::uuid, "outageId") end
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

/** Whether its pause ended by turning it off. All that waited then was held, also what was just being saved. */
export const wasPausedWhenTurnedOff = ({ turnedOffAt, pauseEndedAt }: Route) =>
  turnedOffAt !== null && turnedOffAt.getTime() === pauseEndedAt?.getTime();

/**
 * Makes the waiting deliveries of a route that is off Not sent, as many as fit in one save. Says whether that was all.
 * One that is on its way is left as it is.
 */
export async function clearStep(tx: Transaction, boss: PgBoss, route: Route) {
  const notSent = await tx.$queryRaw<{ oldJobId: string | null }[]>`
    with waiting as (
      select id, "jobId" as "oldJobId"
      from "Delivery" delivery
      where "routeId" = ${route.id}::uuid and state = 'waiting'
        and not exists (select from "Try" where "deliveryId" = delivery.id and outcome is null)
      order by number
      limit ${rules.deliveriesPerCatchUpStep}
    )
    update "Delivery" delivery
    set state = 'not_sent', "finishedAt" = ${route.turnedOffAt}, "jobId" = null, "nextTryAt" = null,
      -- One that came or was re-sent after the pause ended was not held.
      "outageId" = case when (${wasPausedWhenTurnedOff(route)} or number <= ${route.heldUpTo ?? 0})
          and ("resentAt"[cardinality("resentAt")] > ${route.pauseEndedAt}) is not true
        then coalesce(${route.outageId}::uuid, "outageId") else "outageId" end
    from waiting where delivery.id = waiting.id
    returning "oldJobId"`;
  const oldJobs = notSent.flatMap(({ oldJobId }) => oldJobId ?? []);
  const isDone = notSent.length < rules.deliveriesPerCatchUpStep;
  if (isDone && route.jobId) oldJobs.push(route.jobId);
  if (oldJobs.length > 0)
    await boss.deleteJob(DELIVERY_QUEUE, oldJobs, { db: fromPrisma(tx) });
  if (!isDone) return false;

  await tx.route.update({
    where: { id: route.id },
    // Nothing that was held goes out any more, also when the route is turned on again.
    data: { jobId: null, outageId: null, heldUpTo: null, pauseEndedAt: null },
  });
  // Its events can wait in the outage after the route has left it.
  const open = await tx.outage.findFirst({
    where: { appId: route.appId, endedAt: null },
  });
  await endOutageIfOver(tx, open?.id ?? null);
  return true;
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

export const waitsUntil = ({ askedToWaitUntil }: Route) =>
  Number(askedToWaitUntil) > Date.now() ? askedToWaitUntil : null;

/** "The app asked us to wait. We try Stripe again at 09:31 and Shopify every minute.", or null when none of them waits. */
export function tellWaits(
  routes: (Route & { sender: { name: string } })[],
  tellTime: (at: Date) => string,
  isNamed = false,
) {
  const waiting = routes
    .filter(waitsUntil)
    .toSorted(
      (one, other) =>
        Number(one.askedToWaitUntil) - Number(other.askedToWaitUntil),
    );
  if (waiting.length === 0) return null;
  const named = new Map<string, string[]>();
  for (const route of new Set([...waiting, ...routes])) {
    const until = waitsUntil(route);
    const pace = until
      ? `at ${tellTime(until)}`
      : `every ${every(secondsBetweenChecks(route))}`;
    named.set(pace, [...(named.get(pace) ?? []), route.sender.name]);
  }
  const list = new Intl.ListFormat("en-GB");
  const tries = [...named].map(([pace, senders], index) =>
    [
      (isNamed || named.size > 1) && list.format(senders),
      index === 0 && "again",
      pace,
    ]
      .filter(Boolean)
      .join(" "),
  );
  return `The app asked us to wait. We try ${list.format(tries)}.`;
}

/** Of senders that are not tried equally often it tells the shortest time, unless one of them waits for the app. */
export const tellPace = (
  routes: Parameters<typeof tellWaits>[0],
  timeZone: string | null,
) =>
  tellWaits(routes, (at) => time(at, timeZone)) ??
  `We try again every ${every(Math.min(...routes.map(secondsBetweenChecks)))}.`;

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
