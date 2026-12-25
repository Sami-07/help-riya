import { fromPrisma, type PgBoss } from "pg-boss";
import { lockAccount } from "./account.ts";
import { assertUrl } from "./app-url.ts";
import type { Prisma, PrismaClient, Route } from "./generated/client.ts";
import { outageMessageId } from "./message.ts";
import { endOutageIfOver } from "./outage.ts";
import { DELIVERY_QUEUE } from "./queue.ts";
import {
  endPause,
  findOpenCheck,
  lockRoute,
  queueRouteJob,
  secondsChecked,
} from "./route.ts";
import { rules } from "./rules.ts";

type Transaction = Prisma.TransactionClient;

// A route can be locked for as long as the receiver may take to save an event.
const TRANSACTION = { maxWait: 5_000, timeout: 10_000 };

/** The app gets no request any more, checks included, until its owner resumes it. */
export function pauseApp(
  prisma: PrismaClient,
  boss: PgBoss,
  accountId: string,
  appId: string,
) {
  return onApp(prisma, boss, accountId, appId, async (tx, app) => {
    if (app.pausedByOwnerAt) return;
    const startedAt = new Date();
    await tx.app.update({
      where: { id: appId },
      data: {
        pausedByOwnerAt: startedAt,
        ownerPauses: { create: { startedAt } },
      },
    });
    for (const { id } of app.routes) {
      await dropJob(tx, boss, await lockRoute(tx, id));
      // Deliveries that still have a job are held when their job comes up.
      await tx.route.update({
        where: { id },
        data: { jobId: null, pauseNumber: { increment: 1 } },
      });
    }
  });
}

/** Ends the owner's pause and ours. The worker then sends what was held, as after an accepted check. */
export function resumeApp(
  prisma: PrismaClient,
  boss: PgBoss,
  accountId: string,
  appId: string,
) {
  return onApp(prisma, boss, accountId, appId, async (tx, app) => {
    await tx.app.update({
      where: { id: appId },
      data: { pausedByOwnerAt: null },
    });
    const at = new Date();
    await waitAgainIfWeHadStopped(tx, appId);
    await tx.ownerPause.updateMany({
      where: { appId, endedAt: null },
      data: { endedAt: at },
    });
    let isResumed = app.pausedByOwnerAt !== null;
    for (const { id } of app.routes) {
      const route = await lockRoute(tx, id);
      if (!app.pausedByOwnerAt && route.state === "sending") continue;
      isResumed = true;
      await dropJob(tx, boss, route);
      await endPause(tx, id);
      await queueRouteJob(tx, boss, route, { catchUpAfter: 0 }, 0);
    }
    if (isResumed)
      await tx.ownerRestart.create({ data: { appId, button: "resume", at } });
  });
}

/** An app that is still failing after this starts its wait again and gets a new "failing" message. */
async function waitAgainIfWeHadStopped(tx: Transaction, appId: string) {
  const outage = await tx.outage.findFirst({ where: { appId, endedAt: null } });
  if (!outage) return;
  const told = await tx.message.findUnique({
    where: { id: outageMessageId("stopped_trying", outage) },
  });
  if (told)
    await tx.outage.update({
      where: { id: outage.id },
      data: { waitsFrom: null },
    });
}

/** Sends a check at once on each route that we paused, also on one whose checking had stopped. */
export function tryAppNow(
  prisma: PrismaClient,
  boss: PgBoss,
  accountId: string,
  appId: string,
) {
  return onApp(prisma, boss, accountId, appId, async (tx, app) => {
    if (app.pausedByOwnerAt) return;
    const at = new Date();
    let isTried = false;
    for (const { id } of app.routes) {
      const route = await lockRoute(tx, id);
      if (route.state === "sending" || (await findOpenCheck(tx, route)))
        continue;
      isTried = true;
      await dropJob(tx, boss, route);
      if (
        route.checkingStoppedAt ||
        secondsChecked(route) >= rules.checkingStopsAfterSeconds
      )
        await tx.route.update({
          where: { id },
          data: { checkingStoppedAt: null, checkingSince: at },
        });
      await queueRouteJob(tx, boss, route, {}, 0);
    }
    if (isTried)
      await tx.ownerRestart.create({ data: { appId, button: "try_now", at } });
  });
}

export const MINUTES_BEFORE_FAILING_MESSAGE = [1, 5, 15, 30, 60];

export async function updateApp(
  prisma: PrismaClient,
  accountId: string,
  appId: string,
  settings: {
    name?: string;
    url?: string;
    minutesBeforeFailingMessage?: number;
  },
) {
  const { name, url, minutesBeforeFailingMessage: minutes } = settings;
  if (name?.trim() === "") throw new Error("An app needs a name");
  if (url !== undefined) assertUrl(url);
  if (
    minutes !== undefined &&
    !MINUTES_BEFORE_FAILING_MESSAGE.includes(minutes)
  )
    throw new Error("The wait can be 1, 5, 15, 30 or 60 minutes");
  const { count } = await prisma.app.updateMany({
    where: {
      id: appId,
      accountId,
      // We host a test app, so its URL is ours.
      ...(url !== undefined && { kind: "own_url" }),
    },
    data: { name, url, minutesBeforeFailingMessage: minutes },
  });
  if (count === 0) throw new Error("The account has no such app");
}

/** No new delivery is made for the route, and the waiting ones become Not sent. One that is on its way may still get through. */
export async function turnRouteOff(
  prisma: PrismaClient,
  boss: PgBoss,
  accountId: string,
  appId: string,
  senderId: string,
) {
  await boss.start();
  const turnedOffAt = new Date();
  let isOff = false;
  while (!isOff)
    isOff = await prisma.$transaction(async (tx) => {
      const found = await tx.route.findUnique({
        where: { senderId_appId: { senderId, appId }, app: { accountId } },
        select: { id: true },
      });
      if (!found) throw new Error("The account has no such route");
      const routeId = found.id;
      // The receiver shares a lock on the route while it saves an event, and this one waits for it.
      await tx.$queryRaw`select id from "Route" where id = ${routeId}::uuid for update`;
      const route = await tx.route.findUniqueOrThrow({
        where: { id: routeId },
      });
      if (!route.isOn) return true;
      const notSent = await tx.$queryRaw<{ oldJobId: string | null }[]>`
        with waiting as (
          select id, "jobId" as "oldJobId"
          from "Delivery" delivery
          where "routeId" = ${routeId}::uuid and state = 'waiting'
            and not exists (select from "Try" where "deliveryId" = delivery.id and outcome is null)
          order by number
          limit ${rules.deliveriesPerCatchUpStep}
        )
        update "Delivery" delivery
        set state = 'not_sent', "finishedAt" = ${turnedOffAt}, "jobId" = null, "nextTryAt" = null,
          "outageId" = coalesce(${route.outageId}::uuid, "outageId")
        from waiting where delivery.id = waiting.id
        returning "oldJobId"`;
      const oldJobs = notSent.flatMap(({ oldJobId }) => oldJobId ?? []);
      if (oldJobs.length > 0)
        await boss.deleteJob(DELIVERY_QUEUE, oldJobs, { db: fromPrisma(tx) });
      // Events cannot be saved while the route is locked, so the rest is for the next short step.
      if (notSent.length === rules.deliveriesPerCatchUpStep) return false;

      await dropJob(tx, boss, route);
      await endPause(tx, routeId);
      await tx.route.update({
        where: { id: routeId },
        data: { isOn: false, turnedOffAt, jobId: null, outageId: null },
      });
      // Its events can wait in the outage after the route has left it.
      const open = await tx.outage.findFirst({
        where: { appId, endedAt: null },
      });
      await endOutageIfOver(tx, open?.id ?? null);
      return true;
    }, TRANSACTION);
}

/** Only events that arrive from now on are delivered. A sender that was left unticked from the start has no route yet. */
export async function turnRouteOn(
  prisma: PrismaClient,
  accountId: string,
  appId: string,
  senderId: string,
) {
  await prisma.$transaction(async (tx) => {
    await lockAccount(tx, accountId);
    const app = await tx.app.findUnique({ where: { id: appId, accountId } });
    const sender = await tx.sender.findUnique({
      where: { id: senderId, accountId },
    });
    if (!app || !sender)
      throw new Error("The account has no such app or sender");
    await tx.route.upsert({
      where: { senderId_appId: { senderId, appId } },
      create: { senderId, appId },
      update: { isOn: true },
    });
  }, TRANSACTION);
}

async function onApp(
  prisma: PrismaClient,
  boss: PgBoss,
  accountId: string,
  appId: string,
  change: (
    tx: Transaction,
    app: Prisma.AppGetPayload<{ include: { routes: true } }>,
  ) => Promise<void>,
) {
  await boss.start();
  await prisma.$transaction(async (tx) => {
    // The app gets no new route while this goes on, and no second press gets in between.
    await lockAccount(tx, accountId);
    const app = await tx.app.findUnique({
      where: { id: appId, accountId },
      include: { routes: { where: { isOn: true }, orderBy: { id: "asc" } } },
    });
    if (!app) throw new Error("The account has no such app");
    await change(tx, app);
  }, TRANSACTION);
}

/** Takes away the job of a route that is about to get another one, or none. */
async function dropJob(tx: Transaction, boss: PgBoss, route: Route) {
  if (route.jobId === null) return;
  const openCheck = await findOpenCheck(tx, route);
  // A check that is out goes on as the job of its delivery, which is sent again if the worker dies with it.
  if (openCheck)
    await tx.delivery.update({
      where: { id: openCheck.deliveryId },
      data: { jobId: route.jobId },
    });
  else
    await boss.deleteJob(DELIVERY_QUEUE, route.jobId, { db: fromPrisma(tx) });
}
