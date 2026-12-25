import { isDeepStrictEqual } from "node:util";
import { lockAccount } from "database/account";
import type {
  createPrisma,
  DeliveryState,
  MessageKind,
  Outage,
  Prisma,
} from "database/client";
import {
  countEmails,
  failingMessageDueAt,
  outageMessageId,
} from "database/message";
import { findOutage } from "database/outage";
import { secondsBetweenChecks } from "database/route";
import { rules } from "database/rules";
import { askResend } from "./resend.ts";
import {
  failingWords,
  pausedByOwnerWords,
  stillFailingWords,
  stoppedTryingWords,
  stuckEventsWords,
  workingAgainWords,
  type Facts,
} from "./words.ts";

type Database = ReturnType<typeof createPrisma>;
type App = NonNullable<Awaited<ReturnType<typeof findApp>>>;
type Due = {
  id: string;
  kind: MessageKind;
  outageId?: string;
  /** The stuck deliveries that it tells about. */
  stuckDeliveryIds?: string[];
  words: { subject: string; paragraphs: string[] };
};

const TRANSACTION = { maxWait: 5_000, timeout: 5_000 };
const LAST_EMAIL_TODAY =
  "This is the last email today. Further messages are in the product.";

/** Saves every message that is due and has Resend send the ones that go out by email. */
export async function lookForMessages(prisma: Database) {
  for (const { id } of await findAppsToLookAt(prisma)) {
    try {
      while (await saveNextDue(prisma, id));
    } catch (error) {
      // The other apps get their messages. This one is looked at again next time.
      console.error("A message was not saved:", error);
    }
  }
  await sendEmails(prisma);
}

function findAppsToLookAt(prisma: Database) {
  const now = Date.now();
  const secondsAgo = (seconds: number) => new Date(now - seconds * 1000);
  return prisma.$queryRaw<{ id: string }[]>`
    select id from "App" app
    where "pausedByOwnerAt" <= ${secondsAgo(rules.ownerPauseMessageAfterSeconds)}
      or "pausedByOwnerAt" is null and exists (
        select from "Outage" where "appId" = app.id and "endedAt" is null and "waitsFrom" is not null)
      or exists (
        select from "Outage" outage
        join "Message" told on told."outageId" = outage.id and told.kind in ('failing', 'stopped_trying')
        where outage."appId" = app.id and outage."endedAt" is not null
          and not exists (select from "Message" where "outageId" = outage.id and kind = 'working_again'))
      or ("toldOfStuckAt" is null or "toldOfStuckAt" <= ${secondsAgo(rules.secondsBetweenStuckMessages)}) and exists (
        select from "Delivery"
        where "appId" = app.id and state = 'stuck' and ("toldAt" is null or "toldAt" < "finishedAt"))
    order by id`;
}

const findApp = (prisma: Prisma.TransactionClient, id: string) =>
  prisma.app.findUnique({
    where: { id },
    include: {
      account: true,
      routes: {
        where: { isOn: true },
        include: { sender: { select: { name: true } } },
      },
      outages: {
        where: {
          OR: [
            { endedAt: null },
            {
              messages: {
                some: { kind: { in: ["failing", "stopped_trying"] } },
                none: { kind: "working_again" },
              },
            },
          ],
        },
        orderBy: { pausedAt: "asc" },
      },
    },
  });

/** What decides which message is due. */
const stateOf = (app: App | null) =>
  app && {
    pausedByOwnerAt: app.pausedByOwnerAt,
    outages: app.outages.map(({ id, endedAt, waitsFrom }) => ({
      id,
      endedAt,
      waitsFrom,
    })),
    routes: app.routes.map(({ id, state, outageId, checkingStoppedAt }) => ({
      id,
      state,
      outageId,
      checkingStoppedAt,
    })),
  };

/** Says whether to look at the app again: it saved a message, or the app changed before it could. */
async function saveNextDue(prisma: Database, appId: string) {
  const app = await findApp(prisma, appId);
  if (!app) return false;
  const now = new Date();
  const due =
    (await findWorkingAgain(prisma, app, now)) ??
    (app.pausedByOwnerAt
      ? await findStillPaused(prisma, app, app.pausedByOwnerAt, now)
      : await findStillFailing(prisma, app, now)) ??
    (await findStuck(prisma, app, now));
  return due ? save(prisma, app, due, now) : false;
}

function save(
  prisma: Database,
  app: App,
  { id, kind, outageId, stuckDeliveryIds = [], words }: Due,
  createdAt: Date,
) {
  const { id: appId, name, account } = app;
  return prisma.$transaction(async (tx) => {
    // The emails of an account are counted one after another, and its owner's buttons wait.
    await lockAccount(tx, account.id);
    // A route that is paused again waits as well, to see whether the owner was told.
    await tx.$queryRaw`select id from "Outage" where "appId" = ${appId}::uuid and "endedAt" is null for no key update`;
    if (!isDeepStrictEqual(stateOf(await findApp(tx, appId)), stateOf(app)))
      return true;
    // Another worker was faster.
    if (await isSaved(tx, id)) return false;
    const { count } = await countEmails(tx, account.id, createdAt);
    const isEmailed = account.hasRealInbox && count < rules.emailsPerAccount;
    const isLast = isEmailed && count === rules.emailsPerAccount - 1;
    await tx.message.create({
      data: {
        id,
        accountId: account.id,
        appId,
        outageId,
        kind,
        subject: words.subject,
        body: [
          ...words.paragraphs,
          ...(isLast ? [LAST_EMAIL_TODAY] : []),
          `Open ${tidy(name)} in Catchup`,
        ].join("\n\n"),
        createdAt,
        outcome: isEmailed
          ? null
          : account.hasRealInbox
            ? "limit_reached"
            : "no_real_inbox",
      },
    });
    if (stuckDeliveryIds.length > 0) {
      await tx.$executeRaw`
        update "Delivery" set "toldAt" = greatest(${createdAt}, "finishedAt") where id = any(${stuckDeliveryIds}::uuid[])`;
      await tx.app.update({
        where: { id: appId },
        data: { toldOfStuckAt: createdAt },
      });
    }
    return true;
  }, TRANSACTION);
}

async function findWorkingAgain(
  prisma: Database,
  app: App,
  now: Date,
): Promise<Due | undefined> {
  for (const outage of app.outages) {
    if (outage.endedAt === null) continue;
    const recoveredAt = await findRecovery(prisma, outage);
    if (!recoveredAt) continue;
    const over = await findOutage(prisma, app.accountId, outage.id);
    if (!over) continue;
    const { waited, delivered, stuck, waiting, events, lastReply } = over;
    const wereStuck = events.flatMap(({ delivery }) =>
      delivery.state === "stuck" ? [delivery.id] : [],
    );
    // Its owner can have re-sent some of them already.
    const theirStates = await prisma.delivery.findMany({
      where: { id: { in: wereStuck } },
      select: { id: true, state: true },
    });
    const idsNow = (state: DeliveryState) =>
      theirStates.filter((one) => one.state === state).map(({ id }) => id);
    const stuckNow = idsNow("stuck");
    // The last one to fail was turned off by the owner, and from then on nothing failed.
    const since =
      lastReply && lastReply.at > recoveredAt ? outage.endedAt : recoveredAt;
    return {
      id: outageMessageId("working_again", outage),
      kind: "working_again",
      outageId: outage.id,
      stuckDeliveryIds: stuckNow,
      words: workingAgainWords({
        ...factsOf(app, now),
        since,
        waited,
        delivered: delivered + idsNow("delivered").length,
        stuck: stuckNow.length,
        notSent: waited - delivered - stuck - waiting,
      }),
    };
  }
}

/**
 * When the last of the senders that recovered got an event through after its own last failure, also one that did not
 * wait, or that came after the outage when all that waited got stuck. A sender that the owner turned off is left out.
 */
async function findRecovery(
  prisma: Database,
  { id, appId, pausedAt, endedAt }: Outage,
) {
  const [found] = await prisma.$queryRaw<{ at: Date | null }[]>`
    with run as (
      select id as "deliveryId", "routeId", coalesce(cardinality("resentAt"), 0) as resend, state
      from "Delivery" where "outageId" = ${id}::uuid
      union all
      select earlier."deliveryId", delivery."routeId", earlier.resend, earlier.state
      from "EarlierRun" earlier join "Delivery" delivery on delivery.id = earlier."deliveryId"
      where earlier."outageId" = ${id}::uuid
    ), failed as (
      select run."routeId", max(coalesce(one."finishedAt", one."startedAt")) as at
      from run join "Try" one on one."deliveryId" = run."deliveryId" and one.resend = run.resend
      where one.outcome = 'failure' and (one."pausedRoute" or one.kind = 'check')
      group by run."routeId"
    ), recovered as (
      select min(taken."finishedAt") as at
      from (select "routeId", bool_or(state = 'not_sent') as "wasTurnedOff" from run group by "routeId") route
      left join failed on failed."routeId" = route."routeId"
      join "Try" taken on taken."routeId" = route."routeId" and taken.outcome = 'success'
      where taken."finishedAt" > coalesce(failed.at, ${pausedAt})
        and (taken."finishedAt" <= ${endedAt} or not route."wasTurnedOff")
        and not exists (
          select from "Outage" later
          where later."appId" = ${appId}::uuid and later."pausedAt" > ${pausedAt} and later."startedAt" < taken."finishedAt")
      group by route."routeId"
    )
    select max(at) as at from recovered`;
  return found?.at ?? null;
}

/** "Failing", "still failing" or "stopped trying": how the open outage goes on. */
async function findStillFailing(
  prisma: Database,
  app: App,
  now: Date,
): Promise<Due | undefined> {
  const outage = app.outages.find(({ endedAt }) => endedAt === null);
  // It is empty after a Resume, until the app fails again.
  if (!outage?.waitsFrom) return;
  const stoppedId = outageMessageId("stopped_trying", outage);
  if (await isSaved(prisma, stoppedId)) return;
  const itsRoutes = app.routes.filter(({ outageId }) => outageId === outage.id);
  const paused = itsRoutes.filter(({ state }) => state === "paused");
  const checked = paused.filter(({ checkingStoppedAt }) => !checkingStoppedAt);
  const stopped = paused.filter(({ checkingStoppedAt }) => checkingStoppedAt);

  const readFacts = async () => {
    const open = await findOutage(prisma, app.accountId, outage.id);
    return {
      ...factsOf(app, now),
      since: outage.failingSince,
      waiting: (open?.events ?? [])
        .filter(({ delivery }) => delivery.state === "waiting")
        .map(({ sender }) => sender.name),
      lastReply: open?.lastReply ?? null,
    };
  };
  if (checked.length === 0) {
    // One that is not paused has recovered and is sending what waited.
    if (paused.length === 0 || paused.length < itsRoutes.length) return;
    return {
      id: stoppedId,
      kind: "stopped_trying",
      outageId: outage.id,
      words: stoppedTryingWords(await readFacts()),
    };
  }

  const pace = {
    secondsBetweenChecks: Math.min(...checked.map(secondsBetweenChecks)),
    stillTried: checked.map(({ sender }) => sender.name),
    stopped: stopped.map(({ sender }) => sender.name),
  };
  const failingId = outageMessageId("failing", outage);
  const failing = await prisma.message.findUnique({ where: { id: failingId } });
  if (!failing) {
    if (failingMessageDueAt(app, outage.waitsFrom) > now) return;
    const taken = await prisma.try.findFirst({
      where: {
        routeId: { in: paused.map(({ id }) => id) },
        outcome: "success",
        finishedAt: { gt: outage.failingSince },
      },
      select: { id: true },
    });
    return {
      id: failingId,
      kind: "failing",
      outageId: outage.id,
      words: failingWords({
        ...(await readFacts()),
        ...pace,
        onlyFrom:
          paused.length < app.routes.length
            ? paused.map(({ sender }) => sender.name)
            : [],
        tookSome: taken !== null,
      }),
    };
  }
  const dayNumber = Math.floor(
    secondsBetween(failing.createdAt, now) / rules.secondsBetweenReminders,
  );
  const id = outageMessageId("still_failing", outage, dayNumber);
  if (dayNumber < 1 || (await isSaved(prisma, id))) return;
  return {
    id,
    kind: "still_failing",
    outageId: outage.id,
    words: stillFailingWords({
      ...(await readFacts()),
      ...pace,
    }),
  };
}

async function findStuck(
  prisma: Database,
  app: App,
  now: Date,
): Promise<Due | undefined> {
  const { id: appId, toldOfStuckAt } = app;
  if (
    toldOfStuckAt &&
    secondsBetween(toldOfStuckAt, now) < rules.secondsBetweenStuckMessages
  )
    return;
  const notTold = await prisma.$queryRaw<{ id: string; finishedAt: Date }[]>`
    select id, "finishedAt" from "Delivery"
    where "appId" = ${appId}::uuid and state = 'stuck' and ("toldAt" is null or "toldAt" < "finishedAt")
    order by "finishedAt", id`;
  const [oldest] = notTold;
  if (!oldest) return;
  const lastReply = await prisma.try.findFirst({
    where: { deliveryId: notTold.at(-1)?.id, outcome: "failure" },
    orderBy: { startedAt: "desc" },
  });
  return {
    id: [
      appId,
      "stuck_events",
      oldest.finishedAt.toISOString(),
      oldest.id,
    ].join(":"),
    kind: "stuck_events",
    stuckDeliveryIds: notTold.map(({ id }) => id),
    words: stuckEventsWords({
      ...factsOf(app, now),
      stuck: await prisma.delivery.count({ where: { appId, state: "stuck" } }),
      isFirst: toldOfStuckAt === null,
      lastReply,
    }),
  };
}

async function findStillPaused(
  prisma: Database,
  app: App,
  pausedAt: Date,
  now: Date,
): Promise<Due | undefined> {
  const { id: appId, routes } = app;
  const overdue =
    secondsBetween(pausedAt, now) - rules.ownerPauseMessageAfterSeconds;
  if (overdue < 0) return;
  const day = Math.floor(overdue / rules.secondsBetweenReminders) + 1;
  const id = `${appId}:paused_by_owner:${pausedAt.toISOString()}:day-${String(day)}`;
  if (await isSaved(prisma, id)) return;
  const counts = await prisma.delivery.groupBy({
    by: ["routeId"],
    where: { appId, state: "waiting" },
    _count: true,
  });
  const waiting = counts.flatMap(({ routeId, _count }) => {
    const route = routes.find((one) => one.id === routeId);
    return route ? Array<string>(_count).fill(route.sender.name) : [];
  });
  return {
    id,
    kind: "paused_by_owner",
    words: pausedByOwnerWords({ ...factsOf(app, now), pausedAt, waiting }),
  };
}

/** Each message whose email Resend has not answered for yet, also one that a worker left behind when it stopped. */
async function sendEmails(prisma: Database) {
  const askedLongAgo = () => ({
    outcome: null,
    OR: [
      { askedAt: null },
      {
        askedAt: {
          lt: new Date(Date.now() - rules.askResendAgainAfterSeconds * 1000),
        },
      },
    ],
  });
  const messages = await prisma.message.findMany({
    where: { outcome: null },
    orderBy: { createdAt: "asc" },
    include: { account: true },
  });
  // Those of one app go out in the order they were decided, so one without an answer holds the newer ones back.
  const waitingApps = new Set<string>();
  for (const message of messages) {
    if (waitingApps.has(message.appId)) continue;
    const where = { id: message.id };
    const isTooLate =
      secondsBetween(message.createdAt, new Date()) >
      rules.stopAskingResendAfterSeconds;
    // Two workers can find the same one. Only the first to write this asks for it.
    const { count } = await prisma.message.updateMany({
      where: { ...where, ...askedLongAgo() },
      data: { askedAt: new Date() },
    });
    if (count === 0) {
      waitingApps.add(message.appId);
      continue;
    }
    const answer = isTooLate
      ? { outcome: "refused" as const }
      : await askResend(message);
    // Resend cannot be reached now, so the rest waits for the next look.
    if (!answer) return;
    // Our key or domain is refused for all of them.
    if (answer.outcome === null) {
      await prisma.message.updateMany({
        where: { outcome: null },
        data: answer,
      });
      return;
    }
    await prisma.message.update({ where, data: answer });
  }
}

const secondsBetween = (from: Date, to: Date) =>
  (to.getTime() - from.getTime()) / 1000;

const isSaved = async (db: Prisma.TransactionClient, id: string) =>
  (await db.message.count({ where: { id } })) > 0;

const tidy = (name: string) => name.replaceAll(/\s+/g, " ").trim();

const factsOf = ({ name, account }: App, now: Date): Facts => ({
  app: tidy(name),
  timeZone: account.timeZone,
  hasRealInbox: account.hasRealInbox,
  now,
});
