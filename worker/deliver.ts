import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { createPrisma } from "database/client";
import { DELIVERY_QUEUE, type DeliveryJob } from "database/queue";
import { rules } from "database/rules";
import { fromPrisma, type Job, type PgBoss } from "pg-boss";
import { send } from "./send.ts";

const ASK_DATABASE_AGAIN_AFTER_MS = 1_000;
// 33 sends share 6 connections, so a step may have to wait for one.
const TRANSACTION = { maxWait: 5_000, timeout: 5_000 };

// The deliveries this worker is sending, or whose reply it is still saving.
export const underWay = new Map<string, Promise<void>>();

/** One try: save that it started, send the event, save how it went. No transaction is open while the app is asked. */
export async function deliver(
  prisma: ReturnType<typeof createPrisma>,
  boss: PgBoss,
  job: Job<DeliveryJob>,
) {
  const { deliveryId } = job.data;
  // pg-boss gives a job out again after 20 seconds, also when this worker is alive and still holds the reply.
  await underWay.get(deliveryId);

  const started = await start(prisma, job).catch(async (error: unknown) => {
    console.error("A try was not started:", error);
    // pg-boss gives a failed job out again at once.
    await sleep(ASK_DATABASE_AGAIN_AFTER_MS);
    throw error;
  });
  if (!started) return;

  const sending = sendAndSave(prisma, boss, job, started);
  underWay.set(deliveryId, sending);
  await sending;
  underWay.delete(deliveryId);
}

async function sendAndSave(
  prisma: ReturnType<typeof createPrisma>,
  boss: PgBoss,
  job: Job<DeliveryJob>,
  { tryId, event, url }: NonNullable<Awaited<ReturnType<typeof start>>>,
) {
  const result = await send(event, url);
  // The app has the event by now. Saving again is safe, and giving up would send it a second time.
  for (;;) {
    try {
      await finish(prisma, boss, job, tryId, result);
      return;
    } catch (error) {
      console.error("A reply was not saved, saving it again:", error);
      await sleep(ASK_DATABASE_AGAIN_AFTER_MS);
    }
  }
}

function start(prisma: ReturnType<typeof createPrisma>, job: Job<DeliveryJob>) {
  // Only the job that the delivery expects may change it.
  const expected = {
    id: job.data.deliveryId,
    state: "waiting" as const,
    jobId: job.id,
  };
  return prisma.$transaction(async (tx) => {
    const delivery = await tx.delivery.findUnique({
      where: expected,
      include: {
        event: {
          select: { id: true, receivedAt: true, body: true, headers: true },
        },
        app: { select: { url: true } },
      },
    });
    if (!delivery) return null;
    const isOutOfTries = delivery.triesLeft === 0;

    // Only a worker that stopped leaves a try open. It was counted when it started.
    await tx.try.updateMany({
      where: { deliveryId: delivery.id, outcome: null },
      data: {
        outcome: "no_reply_recorded",
        reason: `No reply recorded. Our worker restarted.${isOutOfTries ? "" : " Sent again."}`,
      },
    });
    const { count } = await tx.delivery.updateMany({
      where: expected,
      data: isOutOfTries
        ? {
            state: "stuck",
            finishedAt: new Date(),
            nextTryAt: null,
            jobId: null,
          }
        : { triesLeft: { decrement: 1 }, nextTryAt: null },
    });
    if (count === 0 || isOutOfTries) return null;

    const { id: tryId } = await tx.try.create({
      data: {
        deliveryId: delivery.id,
        kind: "normal",
        resend: delivery.resentAt.length,
        startedAt: new Date(),
      },
      select: { id: true },
    });
    return { tryId, event: delivery.event, url: delivery.app.url };
  }, TRANSACTION);
}

function finish(
  prisma: ReturnType<typeof createPrisma>,
  boss: PgBoss,
  job: Job<DeliveryJob>,
  tryId: string,
  result: Awaited<ReturnType<typeof send>>,
) {
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.try.updateMany({
      where: { id: tryId, outcome: null },
      data: result,
    });
    // This reply is saved already, or the job was given up on and another one has taken the delivery over.
    if (count === 0) return;

    const db = fromPrisma(tx);
    await boss.complete(DELIVERY_QUEUE, job, null, { db });

    const where = { id: job.data.deliveryId };
    const { triesLeft, appId, number } = await tx.delivery.findUniqueOrThrow({
      where,
    });
    const wait =
      rules.secondsBetweenTries[rules.secondsBetweenTries.length - triesLeft];
    if (result.outcome === "success" || wait === undefined) {
      await tx.delivery.update({
        where,
        data: {
          state: result.outcome === "success" ? "delivered" : "stuck",
          finishedAt: result.finishedAt,
          jobId: null,
        },
      });
      return;
    }

    const jobId = randomUUID();
    await tx.delivery.update({
      where,
      data: { jobId, nextTryAt: new Date(Date.now() + wait * 1000) },
    });
    await boss.send(
      DELIVERY_QUEUE,
      { deliveryId: job.data.deliveryId } satisfies DeliveryJob,
      {
        id: jobId,
        group: { id: appId },
        priority: -number,
        startAfter: wait,
        db,
      },
    );
  }, TRANSACTION);
}
