import { randomUUID } from "node:crypto";
import type { Prisma, Route } from "database/client";
import { endOutageIfOver } from "database/outage";
import { DELIVERY_QUEUE, type DeliveryJob } from "database/queue";
import { endPause, queueRouteJob, secondsBetweenChecks } from "database/route";
import { rules } from "database/rules";
import { fromPrisma, type PgBoss } from "pg-boss";

type Transaction = Prisma.TransactionClient;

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
) {
  // The next step of a catch-up that this pause ends.
  if (route.jobId)
    await boss.deleteJob(DELIVERY_QUEUE, route.jobId, { db: fromPrisma(tx) });
  const pausedAt = new Date();
  const outage = await openOrJoinOutage(tx, route, firstFailedAt, pausedAt);
  // Empty in a new outage, and after a Resume that followed "we have stopped trying".
  if (!outage.waitsFrom)
    await tx.outage.update({
      where: { id: outage.id },
      data: { waitsFrom: pausedAt },
    });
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
  await queueRouteJob(
    tx,
    boss,
    route,
    {},
    secondsBetweenChecks(route) - (Date.now() - lastAt.getTime()) / 1000,
  );
}

export async function resume(tx: Transaction, boss: PgBoss, route: Route) {
  await catchUp(tx, boss, await endPause(tx, route.id), 0);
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
      "nextTryAt" = ${new Date()}, "outageId" = coalesce(${route.outageId}::uuid, "outageId")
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
