import { fromPrisma, type PgBoss } from "pg-boss";
import { lockAccount } from "./account.ts";
import { assertUrl } from "./app-url.ts";
import type { App, Prisma, PrismaClient, Route } from "./generated/client.ts";
import { outageMessageId } from "./message.ts";
import { tellNameTaken } from "./name-taken.ts";
import { DELIVERY_QUEUE } from "./queue.ts";
import {
  clearStep,
  endPause,
  findOpenCheck,
  lockRoute,
  queueRouteJob,
  resume,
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
  return onApp(prisma, boss, accountId, appId, async (tx, app, routes) => {
    if (app.pausedByOwnerAt) return;
    const startedAt = new Date();
    await tx.app.update({
      where: { id: appId },
      data: {
        pausedByOwnerAt: startedAt,
        ownerPauses: { create: { startedAt } },
      },
    });
    for (const route of routes) {
      await dropJob(tx, boss, route);
      // Deliveries that still have a job are held when their job comes up.
      await tx.route.update({
        where: { id: route.id },
        data: { jobId: null, pauseNumber: { increment: 1 } },
      });
    }
  });
}

/** Ends the owner's pause and ours. What was held goes out as after an accepted check. */
export function resumeApp(
  prisma: PrismaClient,
  boss: PgBoss,
  accountId: string,
  appId: string,
) {
  return onApp(prisma, boss, accountId, appId, async (tx, app, routes) => {
    await tx.app.update({
      where: { id: appId },
      data: { pausedByOwnerAt: null },
    });
    const at = new Date();
    await waitAgain(tx, app, routes);
    await tx.ownerPause.updateMany({
      where: { appId, endedAt: null },
      data: { endedAt: at },
    });
    let isResumed = app.pausedByOwnerAt !== null;
    for (const route of routes) {
      if (!app.pausedByOwnerAt && route.state === "sending") continue;
      isResumed = true;
      await dropJob(tx, boss, route);
      await resume(tx, boss, route.id);
    }
    if (isResumed)
      await tx.ownerRestart.create({ data: { appId, button: "resume", at } });
  });
}

/** An app that is still failing after this starts its wait again and gets a new "failing" message. */
async function waitAgain(
  tx: Transaction,
  { id: appId, pausedByOwnerAt }: App,
  routes: Route[],
) {
  const outage = await tx.outage.findFirst({ where: { appId, endedAt: null } });
  if (!outage) return;
  const toldWeStopped = await tx.message.findUnique({
    where: { id: outageMessageId("stopped_trying", outage) },
  });
  const failing = routes.filter(({ state }) => state === "paused");
  // Its message may not be saved yet.
  const hasStopped =
    failing.length > 0 &&
    failing.every(({ checkingStoppedAt }) => checkingStoppedAt);
  if (pausedByOwnerAt || toldWeStopped || hasStopped)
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
  return onApp(prisma, boss, accountId, appId, async (tx, app, routes) => {
    if (app.pausedByOwnerAt) return;
    const at = new Date();
    let isTried = false;
    for (const route of routes) {
      if (route.state === "sending" || (await findOpenCheck(tx, route)))
        continue;
      isTried = true;
      await dropJob(tx, boss, route);
      if (
        route.checkingStoppedAt ||
        secondsChecked(route) >= rules.checkingStopsAfterSeconds
      )
        await tx.route.update({
          where: { id: route.id },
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
  const { count } = await inShortSave(prisma, async (tx) => {
    await lockAccount(tx, accountId);
    return tx.app.updateMany({
      where: {
        id: appId,
        accountId,
        // We host a test app, so its URL is ours.
        ...(url !== undefined && { kind: "own_url" }),
      },
      data: { name, url, minutesBeforeFailingMessage: minutes },
    });
  }).catch(tellNameTaken("app", name ?? ""));
  if (count === 0) throw new Error("The account has no such app");
}

/**
 * No new delivery is made for the route, and the waiting ones become Not sent. One that is on its way may still get through.
 * All in one save, unless an event is being saved for the route at that moment or more wait than fit in one. Then it is
 * off after the first save, and whatever happens to the others, the worker makes sure that the rest becomes Not sent.
 */
export async function turnRouteOff(
  prisma: PrismaClient,
  boss: PgBoss,
  accountId: string,
  appId: string,
  senderId: string,
) {
  await boss.start();
  const found = await prisma.route.findUnique({
    where: { senderId_appId: { senderId, appId }, app: { accountId } },
    select: { id: true },
  });
  if (!found) throw new Error("The account has no such route");
  let isCleared = await inShortSave(prisma, async (tx) => {
    const route = await lockRoute(tx, found.id);
    if (!route.isOn) return false;
    const app = await tx.app.findUniqueOrThrow({ where: { id: appId } });
    await dropJob(tx, boss, route);
    const isPaused = route.state === "paused" || app.pausedByOwnerAt !== null;
    const { heldUpTo, pauseEndedAt } = await endPause(tx, route.id);
    const off = await tx.route.update({
      where: { id: route.id },
      data: {
        isOn: false,
        // The bar on Home shows one right after the other.
        turnedOffAt: pauseEndedAt,
        jobId: null,
        heldUpTo: isPaused ? heldUpTo : route.heldUpTo,
        pauseEndedAt: isPaused ? pauseEndedAt : route.pauseEndedAt,
      },
    });
    // It does not wait for the events that are being saved, of which there may always be some.
    const free = await tx.$queryRaw<unknown[]>`
      select id from "Route" where id = ${route.id}::uuid for update skip locked`;
    if (free.length > 0 && (await clearStep(tx, boss, off))) return true;
    // The worker does the rest if this program stops before it has.
    await queueRouteJob(tx, boss, off, {}, rules.secondsBeforeWorkerClears);
    return false;
  });
  try {
    while (!isCleared)
      isCleared = await inShortSave(prisma, async (tx) => {
        const route = await lockRoute(tx, found.id);
        // Ticked again meanwhile, in another tab. That has cleared it, and it was the owner's last word.
        return route.isOn || clearOff(tx, boss, route);
      });
  } catch (error) {
    // It is off, as she asked, so she gets no error.
    console.error("The worker clears the rest of a route:", error);
  }
}

/**
 * The receiver shares a lock on each route that it saves an event for, and takes none on one that is off. So this waits
 * for the few saves that found the route on, and none of their events is left waiting.
 */
async function clearOff(tx: Transaction, boss: PgBoss, route: Route) {
  await tx.$queryRaw`select id from "Route" where id = ${route.id}::uuid for update`;
  return clearStep(tx, boss, route);
}

/** Only events that arrive from now on are delivered. A sender that was left unticked from the start has no route yet. */
export async function turnRouteOn(
  prisma: PrismaClient,
  boss: PgBoss,
  accountId: string,
  appId: string,
  senderId: string,
) {
  await boss.start();
  let isOn = false;
  while (!isOn)
    isOn = await inShortSave(prisma, async (tx) => {
      await lockAccount(tx, accountId);
      const app = await tx.app.findUnique({ where: { id: appId, accountId } });
      const sender = await tx.sender.findUnique({
        where: { id: senderId, accountId },
      });
      if (!app || !sender)
        throw new Error("The account has no such app or sender");
      const where = { senderId_appId: { senderId, appId } };
      const found = await tx.route.findUnique({ where, select: { id: true } });
      if (found) {
        const route = await lockRoute(tx, found.id);
        // Its events from before must not go out, also when turning it off broke off half way.
        if (!route.isOn && !(await clearOff(tx, boss, route))) return false;
        if (!route.isOn && route.turnedOffAt)
          await tx.routeOff.create({
            data: {
              routeId: route.id,
              startedAt: route.turnedOffAt,
              endedAt: new Date(),
            },
          });
      }
      await tx.route.upsert({
        where,
        create: { senderId, appId },
        update: { isOn: true },
      });
      return true;
    });
}

async function onApp(
  prisma: PrismaClient,
  boss: PgBoss,
  accountId: string,
  appId: string,
  change: (tx: Transaction, app: App, routes: Route[]) => Promise<void>,
) {
  await boss.start();
  await inShortSave(prisma, async (tx) => {
    // The app gets no new route while this goes on, and no second press gets in between.
    await lockAccount(tx, accountId);
    const app = await tx.app.findUnique({
      where: { id: appId, accountId },
      include: {
        routes: {
          where: { isOn: true },
          orderBy: { id: "asc" },
          select: { id: true },
        },
      },
    });
    if (!app) throw new Error("The account has no such app");
    // All of them first: a worker that has one locked may be waiting for the app's outage, which a change can lock.
    const routes: Route[] = [];
    for (const { id } of app.routes) routes.push(await lockRoute(tx, id));
    await change(tx, app, routes);
  });
}

/**
 * The receiver and the worker wait for the locks taken here. When this program stops or hangs in the middle, Postgres
 * lets go of them soon enough for the receiver to still save its event.
 */
export function inShortSave<Result>(
  prisma: PrismaClient,
  change: (tx: Transaction) => Promise<Result>,
) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`
      select set_config('idle_in_transaction_session_timeout', '1s', true), set_config('statement_timeout', '3s', true)`;
    return change(tx);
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
