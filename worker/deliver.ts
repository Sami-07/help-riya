import { setTimeout as sleep } from "node:timers/promises";
import type { createPrisma, Prisma, Route, TryKind } from "database/client";
import {
  DELIVERY_QUEUE,
  type DeliveryJob,
  type RouteJob,
} from "database/queue";
import { endOutageIfOver } from "database/outage";
import {
  catchUp,
  clearStep,
  lockRoute,
  queueRouteJob,
  resume,
  secondsBetweenChecks,
  secondsChecked,
  waitsUntil,
  wasPausedWhenTurnedOff,
} from "database/route";
import { rules } from "database/rules";
import { fromPrisma, type Job, type PgBoss } from "pg-boss";
import {
  giveJobToOldest,
  hold,
  markNotSent,
  pause,
  queueCheck,
  queueDelivery,
  saveWait,
} from "./route.ts";
import { send } from "./send.ts";

type Started = Awaited<ReturnType<typeof openTry>>;

const ASK_DATABASE_AGAIN_AFTER_MS = 1_000;
// 33 sends share 6 connections, so a step may have to wait for one.
const TRANSACTION = { maxWait: 5_000, timeout: 5_000 };

const TO_SEND = {
  event: { select: { id: true, receivedAt: true, body: true, headers: true } },
  app: { select: { url: true, pausedByOwnerAt: true } },
} satisfies Prisma.DeliveryInclude;

// The tries this worker is sending, or whose reply it is still saving, by the ID of their job.
export const underWay = new Map<string, Promise<void>>();

// The tries whose start this worker did not hear was saved. They were not sent.
const unsent = new Set<string>();

/**
 * One try: save that it started, send the event, save how it went. No transaction is open while the app is asked. The
 * job of a route is its next check, which is a try too, or the next step of its catch-up, which sends nothing.
 */
export async function deliver(
  prisma: ReturnType<typeof createPrisma>,
  boss: PgBoss,
  job: Job<DeliveryJob | RouteJob>,
) {
  // pg-boss gives a job out again after 20 seconds, also when this worker is alive and still holds the reply.
  await underWay.get(job.id);

  const started = await start(prisma, boss, job).catch(
    async (error: unknown) => {
      console.error("A try was not started:", error);
      // pg-boss gives a failed job out again at once.
      await sleep(ASK_DATABASE_AGAIN_AFTER_MS);
      throw error;
    },
  );
  if (!started) return;
  unsent.delete(started.tryId);

  const sending = sendAndSave(prisma, boss, job, started);
  underWay.set(job.id, sending);
  await sending;
  underWay.delete(job.id);
}

async function sendAndSave(
  prisma: ReturnType<typeof createPrisma>,
  boss: PgBoss,
  job: Job<DeliveryJob | RouteJob>,
  started: Started,
) {
  const { event, app } = started.delivery;
  const result = await send(event, app.url);
  // The app has the event by now. Saving again is safe, and giving up would send it a second time.
  for (;;) {
    try {
      await finish(prisma, boss, job, started, result);
      return;
    } catch (error) {
      console.error("A reply was not saved, saving it again:", error);
      await sleep(ASK_DATABASE_AGAIN_AFTER_MS);
    }
  }
}

function start(
  prisma: ReturnType<typeof createPrisma>,
  boss: PgBoss,
  { id: jobId, data }: Job<DeliveryJob | RouteJob>,
) {
  return prisma.$transaction(
    async (tx) =>
      "routeId" in data
        ? startRouteStep(tx, boss, jobId, data)
        : startNormal(tx, boss, jobId),
    TRANSACTION,
  );
}

async function startNormal(
  tx: Prisma.TransactionClient,
  boss: PgBoss,
  jobId: string,
) {
  // Only the job that the delivery expects may change it.
  const where = { state: "waiting" as const, jobId };
  const found = await tx.delivery.findFirst({
    where,
    select: { routeId: true },
  });
  if (!found) return null;
  const route = await lockRoute(tx, found.routeId);
  await giveJobToOldest(tx, route.id, jobId);
  const delivery = await tx.delivery.findFirst({ where, include: TO_SEND });
  if (!delivery) return null;
  const deliveryId = delivery.id;
  const isPaused =
    route.state === "paused" || delivery.app.pausedByOwnerAt !== null;
  const open = await tx.try.findFirst({ where: { deliveryId, outcome: null } });
  const notSent = open && unsent.has(open.id) ? open : null;
  // The route was paused after the open try started, or the owner ended the pause that the open check belongs to. So
  // this is as a late failure: the catch-up passed it over.
  const isLate =
    open !== null &&
    (open.pauseNumber !== route.pauseNumber || open.kind === "check");
  const triesLeft = isLate
    ? rules.triesPerDelivery
    : delivery.triesLeft + (notSent ? 1 : 0);
  const isOff = isOffFor(route, open?.startedAt);
  // A first try goes out at once: it is how we learn that the app is back.
  const askedToWaitUntil =
    triesLeft < rules.triesPerDelivery
      ? await retryWaitsUntil(tx, route, deliveryId, triesLeft, notSent?.id)
      : null;
  const goesOut =
    !isOff && !isPaused && triesLeft > 0 && askedToWaitUntil === null;
  if (open && !(notSent && goesOut))
    await closeOpenTry(tx, open.id, goesOut ? " Sent again." : "");
  // Its own job came up before a catch-up or the clearing reached it. It was held until then, so it waited in the outage.
  // One that was re-sent after the pause ended was not held, however old it is.
  const isHeldUntilNow =
    route.outageId !== null &&
    (wasPausedWhenTurnedOff(route) ||
      delivery.number <= (route.heldUpTo ?? 0)) &&
    Number(delivery.resentAt.at(-1) ?? 0) <= Number(route.pauseEndedAt);
  if (isOff) {
    if (isHeldUntilNow && !open) await hold(tx, deliveryId, route);
    await markNotSent(tx, deliveryId, route);
    return null;
  }
  if (isPaused) {
    await hold(tx, deliveryId, route);
    return null;
  }
  if (triesLeft === 0) {
    await tx.delivery.update({
      where: { id: deliveryId },
      data: {
        state: "stuck",
        finishedAt: new Date(),
        nextTryAt: null,
        jobId: null,
      },
    });
    await endOutageIfOver(tx, delivery.outageId);
    return null;
  }
  if (askedToWaitUntil) {
    await queueDelivery(tx, boss, delivery, triesLeft, askedToWaitUntil);
    return null;
  }

  await tx.delivery.update({
    where: { id: deliveryId },
    data: {
      triesLeft: triesLeft - 1,
      nextTryAt: null,
      ...(isHeldUntilNow && { outageId: route.outageId }),
    },
  });
  return openTry(
    tx,
    "normal",
    route,
    { ...delivery, triesLeft: triesLeft - 1 },
    notSent?.id,
  );
}

/** Other events can move the time of the route on and on, so a next try is put off only so long after it was due. */
async function retryWaitsUntil(
  tx: Prisma.TransactionClient,
  route: Route,
  deliveryId: string,
  triesLeft: number,
  notSentId?: string,
) {
  const askedToWaitUntil = waitsUntil(route);
  if (!askedToWaitUntil) return null;
  const last = await tx.try.findFirstOrThrow({
    where: { deliveryId, id: { not: notSentId } },
    orderBy: { startedAt: "desc" },
    select: { startedAt: true, finishedAt: true },
  });
  const { secondsBetweenTries } = rules;
  const usualWait =
    secondsBetweenTries[secondsBetweenTries.length - triesLeft] ?? 0;
  const latest =
    Number(last.finishedAt ?? last.startedAt) +
    (usualWait + Math.max(...secondsBetweenTries)) * 1000;
  if (latest <= Date.now()) return null;
  return new Date(Math.min(latest, askedToWaitUntil.getTime()));
}

async function startRouteStep(
  tx: Prisma.TransactionClient,
  boss: PgBoss,
  jobId: string,
  { routeId, catchUpAfter = 0, isTryNow = false }: RouteJob,
) {
  const route = await lockRoute(tx, routeId);
  // Only the job that the route expects may change it.
  if (route.jobId !== jobId) {
    // The owner changed the route while this check was out, and its worker stopped before the reply was saved.
    const lost = await tx.delivery.findFirst({
      where: { routeId, state: "waiting", jobId },
      select: { id: true },
    });
    return lost && startNormal(tx, boss, jobId);
  }
  if (!route.isOn) {
    // The dashboard stopped before it had turned the route off completely.
    if (!(await clearStep(tx, boss, route)))
      await queueRouteJob(tx, boss, route, {}, 0);
    return null;
  }
  if (route.state === "paused") return startCheck(tx, boss, route, isTryNow);
  await catchUp(tx, boss, route, catchUpAfter);
  return null;
}

/** Whether the route is off, or was turned off after this try had started and is on again only for later events. */
function isOffFor(route: Route, startedAt?: Date) {
  return (
    !route.isOn ||
    (startedAt !== undefined &&
      route.turnedOffAt !== null &&
      startedAt <= route.turnedOffAt)
  );
}

/** Sends one held delivery of a paused route, the next one each time, going round the list. */
async function startCheck(
  tx: Prisma.TransactionClient,
  boss: PgBoss,
  route: Route,
  isTryNow: boolean,
) {
  const askedToWaitUntil = isTryNow ? null : waitsUntil(route);
  const open =
    route.lastCheckedNumber === null
      ? null
      : await tx.try.findFirst({
          where: {
            delivery: { number: route.lastCheckedNumber },
            kind: "check",
            outcome: null,
          },
          include: { delivery: { include: TO_SEND } },
        });
  const stops = secondsChecked(route) >= rules.checkingStopsAfterSeconds;
  if (open) {
    if (unsent.has(open.id) && !stops && !askedToWaitUntil)
      return openTry(tx, "check", route, open.delivery, open.id);
    await closeOpenTry(tx, open.id, "");
  }
  if (stops) {
    const checkingStoppedAt = new Date();
    await tx.route.update({
      where: { id: route.id },
      data: { jobId: null, checkingStoppedAt },
    });
    await tx.routePause.updateMany({
      where: { routeId: route.id, endedAt: null },
      data: { checkingStoppedAt: { push: checkingStoppedAt } },
    });
    return null;
  }
  if (askedToWaitUntil) {
    // It comes up at the usual times until then, so that the end of all checking and a new URL count at once.
    const usualAt = Date.now() + secondsBetweenChecks(route) * 1000;
    const nextAt = new Date(Math.min(usualAt, askedToWaitUntil.getTime()));
    await queueRouteJob(tx, boss, route, {}, nextAt);
    return null;
  }

  // One that was on its way when the route was paused is passed over until its reply is here.
  const held = {
    routeId: route.id,
    state: "waiting" as const,
    tries: { none: { outcome: null } },
  };
  const oldest = { orderBy: { number: "asc" as const }, include: TO_SEND };
  const delivery =
    (await tx.delivery.findFirst({
      where: { ...held, number: { gt: route.lastCheckedNumber ?? 0 } },
      ...oldest,
    })) ?? (await tx.delivery.findFirst({ where: held, ...oldest }));
  if (!delivery) {
    await queueCheck(tx, boss, route, new Date(), route.askedToWaitUntil);
    return null;
  }

  await tx.route.update({
    where: { id: route.id },
    data: { lastCheckedNumber: delivery.number },
  });
  // Its own job may not have come up yet, and must not send it any more.
  if (delivery.jobId) {
    await boss.deleteJob(DELIVERY_QUEUE, delivery.jobId, {
      db: fromPrisma(tx),
    });
    await hold(tx, delivery.id, route);
  }
  return openTry(tx, "check", route, delivery);
}

/** A try is left open by a worker that stopped, or by a start that was saved without this worker hearing so. */
async function closeOpenTry(
  tx: Prisma.TransactionClient,
  id: string,
  whatNext: string,
) {
  await tx.try.update({
    where: { id },
    data: {
      outcome: "no_reply_recorded",
      reason: unsent.has(id)
        ? "Not sent. Our database did not answer."
        : `No reply recorded. Our worker restarted.${whatNext}`,
    },
  });
}

/** Goes on with a try that was started and not sent, when there is one. */
async function openTry(
  tx: Prisma.TransactionClient,
  kind: TryKind,
  route: Route,
  delivery: Prisma.DeliveryGetPayload<{ include: typeof TO_SEND }>,
  notSentId?: string,
) {
  const { pauseNumber } = route;
  const outageId = kind === "check" ? route.outageId : null;
  const start = { kind, pauseNumber, outageId, startedAt: new Date() };
  const select = { id: true };
  const { id: tryId } = notSentId
    ? await tx.try.update({ where: { id: notSentId }, data: start, select })
    : await tx.try.create({
        data: {
          ...start,
          deliveryId: delivery.id,
          routeId: route.id,
          resend: delivery.resentAt.length,
        },
        select,
      });
  unsent.add(tryId);
  return { tryId, ...start, delivery };
}

function finish(
  prisma: ReturnType<typeof createPrisma>,
  boss: PgBoss,
  job: Job<DeliveryJob | RouteJob>,
  { tryId, kind, pauseNumber, startedAt, delivery }: Started,
  { askedToWaitUntil: asked, ...result }: Awaited<ReturnType<typeof send>>,
) {
  return prisma.$transaction(async (tx) => {
    const route = await lockRoute(tx, delivery.routeId);
    const { count } = await tx.try.updateMany({
      where: { id: tryId, outcome: null },
      data: result,
    });
    // This reply is saved already, or the job was given up on and another one has taken the delivery over.
    if (count === 0) return;
    await boss.complete(DELIVERY_QUEUE, job, null, { db: fromPrisma(tx) });

    const where = { id: delivery.id };
    const { finishedAt } = result;
    // The route was paused after this try started, so its reply says nothing about the route any more.
    const isLate = pauseNumber !== route.pauseNumber;
    if (result.outcome === "success") {
      const { outageId } = await tx.delivery.update({
        where,
        data: { state: "delivered", finishedAt, jobId: null },
      });
      if (!isLate && kind === "check" && route.state === "paused")
        await resume(tx, boss, route.id);
      else if (!isLate && route.failuresInARow > 0)
        await tx.route.update({
          where: { id: route.id },
          data: { failuresInARow: 0, firstFailedAt: null },
        });
      await endOutageIfOver(tx, outageId);
      return;
    }

    if (isOffFor(route, startedAt)) {
      await markNotSent(tx, delivery.id, route);
      return;
    }
    // A URL that the owner has replaced meanwhile says nothing about the new one.
    const isAsked =
      asked !== null &&
      (await tx.app.count({
        where: { id: route.appId, url: delivery.app.url },
      })) > 0;
    const askedToWaitUntil =
      isAsked && asked.getTime() > Number(route.askedToWaitUntil)
        ? asked
        : route.askedToWaitUntil;
    if (kind === "check" && !isLate && route.state === "paused") {
      await queueCheck(tx, boss, route, result.startedAt, askedToWaitUntil);
      return;
    }
    // A check that is not late belongs to a pause that the owner has ended.
    if (isLate || kind === "check") {
      if (route.state === "paused") {
        await hold(tx, delivery.id, route);
        if (isAsked) await saveLateWait(tx, route, askedToWaitUntil);
        return;
      }
      await tx.route.update({
        where: { id: route.id },
        data: { askedToWaitUntil },
      });
      await queueDelivery(
        tx,
        boss,
        delivery,
        rules.triesPerDelivery,
        new Date(Math.max(Date.now(), Number(askedToWaitUntil))),
      );
      return;
    }

    const failuresInARow = route.failuresInARow + 1;
    const firstFailedAt = route.firstFailedAt ?? result.startedAt;
    if (failuresInARow >= rules.failuresInARowBeforePause) {
      const paused = await pause(
        tx,
        boss,
        route,
        failuresInARow,
        firstFailedAt,
        askedToWaitUntil,
      );
      await hold(tx, delivery.id, paused);
      await tx.try.update({
        where: { id: tryId },
        data: { pausedRoute: true, outageId: paused.outageId },
      });
      return;
    }
    await tx.route.update({
      where: { id: route.id },
      data: { failuresInARow, firstFailedAt, askedToWaitUntil },
    });

    const { triesLeft } = delivery;
    const wait =
      rules.secondsBetweenTries[rules.secondsBetweenTries.length - triesLeft];
    if (wait === undefined) {
      const { outageId } = await tx.delivery.update({
        where,
        data: { state: "stuck", finishedAt, jobId: null },
      });
      await endOutageIfOver(tx, outageId);
    } else {
      const usualAt = Date.now() + wait * 1000;
      const nextAt = new Date(Math.max(usualAt, Number(askedToWaitUntil)));
      await queueDelivery(tx, boss, delivery, triesLeft, nextAt);
    }
  }, TRANSACTION);
}

/** The check that is queued already waits when it comes up. */
async function saveLateWait(
  tx: Prisma.TransactionClient,
  route: Route,
  askedToWaitUntil: Date | null,
) {
  const lastCheck =
    route.lastCheckedNumber === null
      ? null
      : await tx.try.findFirst({
          where: {
            delivery: { number: route.lastCheckedNumber },
            kind: "check",
          },
          orderBy: { startedAt: "desc" },
          select: { startedAt: true },
        });
  const lastAt = lastCheck?.startedAt ?? route.pausedAt ?? new Date();
  await saveWait(tx, route, lastAt, askedToWaitUntil);
}
