import {
  Prisma,
  type DeliveryState,
  type PrismaClient,
  type SenderKind,
} from "./generated/client.ts";
import { rules } from "./rules.ts";
import { count, howLong, replyInWords } from "./words.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const WITH_APP = {
  app: { select: { id: true, name: true } },
  pauses: {
    select: {
      startedAt: true,
      endedAt: true,
      checkingStoppedAt: true,
      route: { select: { sender: { select: { name: true } } } },
    },
  },
} satisfies Prisma.OutageInclude;

type OutageOfApp = Prisma.OutageGetPayload<{ include: typeof WITH_APP }>;

/**
 * Ends the outage when no route is in it any more and nothing that waited in it is still Waiting. Every step that makes
 * a delivery final or takes a route out of an outage calls this in its own transaction.
 */
export async function endOutageIfOver(
  tx: Prisma.TransactionClient,
  outageId: string | null,
) {
  if (outageId === null) return;
  // Without this, two deliveries that finish at the same moment would each see the other one still Waiting.
  await tx.$queryRaw`select id from "Outage" where id = ${outageId}::uuid for no key update`;
  await tx.$executeRaw`
    update "Outage" outage set "endedAt" = ${new Date()}
    where id = ${outageId}::uuid and "endedAt" is null
      and not exists (select from "Route" where "outageId" = outage.id and "isOn")
      and not exists (select from "Delivery" where "outageId" = outage.id and state = 'waiting')`;
}

/**
 * An outage of the account with its steps and the events that waited in it, the oldest first. With a limit it reads
 * only the newest of them, the newest first.
 */
export async function findOutage(
  prisma: PrismaClient,
  accountId: string,
  outageId: string,
  eventsAtMost?: number,
) {
  const outage = await prisma.outage.findUnique({
    where: { id: outageId, app: { accountId } },
    include: WITH_APP,
  });
  if (!outage) return null;
  const [counts, customers, events, tries, presses] = await Promise.all([
    countWaited(prisma, [outageId]),
    countCustomers(prisma, [outageId]),
    findWaited(prisma, outageId, eventsAtMost),
    findPausesAndChecks(prisma, outageId),
    findPresses(prisma, outage),
  ]);
  const told = tell(outage, counts);
  return {
    ...told,
    customers: tellCustomers(told.waited, customers),
    /** What the app answered while it failed, not the answer that ended the outage. */
    lastReply: tries.findLast(({ outcome }) => outcome === "failure") ?? null,
    events,
    steps: tellSteps(outage, tries, presses),
  };
}

/** The open outages of the account's apps and those that ended in the last 24 hours, the newest first. */
export async function findOutages(prisma: PrismaClient, accountId: string) {
  const outages = await prisma.outage.findMany({
    where: {
      app: { accountId },
      OR: [
        { endedAt: null },
        { endedAt: { gte: new Date(Date.now() - DAY_MS) } },
      ],
    },
    orderBy: { pausedAt: "desc" },
    include: WITH_APP,
  });
  const counts = await countWaited(
    prisma,
    outages.map(({ id }) => id),
  );
  return outages.map((outage) => tell(outage, counts));
}

function tell(
  { pauses, ...outage }: OutageOfApp,
  counts: Awaited<ReturnType<typeof countWaited>>,
) {
  const {
    waited = 0,
    delivered = 0,
    stuck = 0,
    waiting = 0,
  } = counts.find(({ outageId }) => outageId === outage.id) ?? {};
  const ends = pauses.map(({ endedAt }) => endedAt);
  // An outage from before the pauses were kept has none.
  const recoveredAt =
    ends.length === 0
      ? outage.endedAt
      : ends.reduce((last, end) => last && end && (end > last ? end : last));
  return {
    ...outage,
    /** When the last pause of its routes ended. Events that waited can still be on their way after that. */
    recoveredAt,
    /** How long the app failed. */
    lastedMs:
      (recoveredAt?.getTime() ?? Date.now()) - outage.startedAt.getTime(),
    waited,
    delivered,
    stuck,
    waiting,
  };
}

/** The runs that waited in these outages. Of an event that waited in one of them twice, the last run counts. */
const waitedIn = (outageIds: string[]) => Prisma.sql`
  select distinct on ("outageId", id) * from (
    select run."outageId", id, "eventId", number, run.state, run."finishedAt", run.resend
    from "EarlierRun" run join "Delivery" delivery on id = "deliveryId"
    where run."outageId" = any(${outageIds}::uuid[])
    union all
    select "outageId", id, "eventId", number, state, "finishedAt", cardinality("resentAt")
    from "Delivery" where "outageId" = any(${outageIds}::uuid[])
    union all
    -- Held as well, but its own job has not come up yet and nothing is written on it. One that was on its way when the
    -- route was paused is not held until its reply is here.
    select route."outageId", delivery.id, "eventId", number, delivery.state, "finishedAt", cardinality("resentAt")
    from "Route" route join "Delivery" delivery on "routeId" = route.id and delivery.state = 'waiting'
    where route."outageId" = any(${outageIds}::uuid[]) and route.state = 'paused'
      and delivery."outageId" is distinct from route."outageId"
      and not exists (select from "Try" where "deliveryId" = delivery.id and outcome is null)
  ) run
  order by "outageId", id, resend desc nulls last`;

function countWaited(prisma: PrismaClient, outageIds: string[]) {
  return prisma.$queryRaw<
    {
      outageId: string;
      waited: number;
      delivered: number;
      stuck: number;
      waiting: number;
    }[]
  >`
    select "outageId", count(*)::int as waited, count(*) filter (where state = 'delivered')::int as delivered,
      count(*) filter (where state = 'stuck')::int as stuck, count(*) filter (where state = 'waiting')::int as waiting
    from (${waitedIn(outageIds)}) run group by "outageId"`;
}

/** The different customers of all the events that waited in these outages. GitHub's events are not about customers. */
export async function countCustomers(
  prisma: PrismaClient,
  outageIds: string[],
) {
  const [customers] = await prisma.$queryRaw<Customers[]>`
    select count(distinct "customerEmail")::int as known,
      count(*) filter (where "customerEmail" is null)::int as "eventsWithNoEmail"
    from (${waitedIn(outageIds)}) run
    join "Event" event on event.id = "eventId" join "Sender" sender on sender.id = "senderId"
    where kind <> 'github'`;
  return customers ?? { known: 0, eventsWithNoEmail: 0 };
}

const stillStuckIn = (outageId: string) =>
  ({
    state: "stuck",
    OR: [{ outageId }, { earlierRuns: { some: { outageId, state: "stuck" } } }],
  }) satisfies Prisma.DeliveryWhereInput;

/** How many of the events that got Stuck in the outage are still, or again, Stuck now. */
export const countStillStuck = (prisma: PrismaClient, outageId: string) =>
  prisma.delivery.count({ where: stillStuckIn(outageId) });

/** Those events, and whether their sender is still on for the app, because only then they can be re-sent. */
export async function findStillStuck(prisma: PrismaClient, outageId: string) {
  const deliveries = await prisma.delivery.findMany({
    where: stillStuckIn(outageId),
    select: { eventId: true, route: { select: { isOn: true } } },
  });
  return deliveries.map(({ eventId, route }) => ({
    eventId,
    canBeResent: route.isOn,
  }));
}

/** The events that waited in the outage, each with its delivery to this app. */
async function findWaited(
  prisma: PrismaClient,
  outageId: string,
  atMost?: number,
) {
  const newestFirst = atMost === undefined ? Prisma.empty : Prisma.sql`desc`;
  const events = await prisma.$queryRaw<
    {
      id: string;
      receivedAt: Date;
      type: string | null;
      senderEventId: string | null;
      customerEmail: string | null;
      kind: SenderKind;
      name: string;
      deliveryId: string;
      state: DeliveryState;
      finishedAt: Date | null;
    }[]
  >`
    select event.id, "receivedAt", type, "senderEventId", "customerEmail", kind, name, run.id as "deliveryId", state,
      "finishedAt"
    from (
      select * from (${waitedIn([outageId])}) run order by number ${newestFirst} limit ${atMost ?? null}::int
    ) run
    join "Event" event on event.id = "eventId" join "Sender" sender on sender.id = "senderId"
    order by number ${newestFirst}`;
  return events.map(
    ({ kind, name, deliveryId, state, finishedAt, ...event }) => ({
      ...event,
      sender: { kind, name },
      delivery: { id: deliveryId, state, finishedAt },
    }),
  );
}

async function findPausesAndChecks(prisma: PrismaClient, outageId: string) {
  const tries = await prisma.try.findMany({
    where: { outageId, outcome: { not: null } },
    select: {
      kind: true,
      startedAt: true,
      finishedAt: true,
      outcome: true,
      replyCode: true,
      reason: true,
      replyText: true,
      delivery: {
        select: { route: { select: { sender: { select: { name: true } } } } },
      },
    },
  });
  return (
    tries
      // One that was lost with our worker has no end.
      .map((one) => ({ ...one, at: one.finishedAt ?? one.startedAt }))
      .sort((one, other) => one.at.getTime() - other.at.getTime())
  );
}

/** What the owner pressed while the outage was open. */
async function findPresses(
  prisma: PrismaClient,
  { appId, pausedAt, endedAt }: OutageOfApp,
) {
  const during = { gte: pausedAt, lte: endedAt ?? undefined };
  const [restarts, pauses] = await Promise.all([
    prisma.ownerRestart.findMany({ where: { appId, at: during } }),
    prisma.ownerPause.findMany({ where: { appId, startedAt: during } }),
  ]);
  return { restarts, pauses };
}

type Customers = { known: number; eventsWithNoEmail: number };

/** "19 customers" or "at least 19 customers". Empty when none is known. */
export const customersInWords = ({ known, eventsWithNoEmail }: Customers) =>
  known === 0
    ? ""
    : `${eventsWithNoEmail > 0 ? "at least " : ""}${count(known, "customer")}`;

function tellCustomers(waited: number, customers: Customers) {
  const { known, eventsWithNoEmail } = customers;
  const sentences = [`${count(waited, "event")} waited.`];
  if (known > 0)
    sentences.push(
      `${waited === 1 ? "It belongs" : "They belong"} to ${customersInWords(customers)}.`,
    );
  if (eventsWithNoEmail > 0)
    sentences.push(
      eventsWithNoEmail === 1
        ? "1 event has no email, so we can't tell whose it is."
        : `${count(eventsWithNoEmail, "event")} have no email, so we can't tell whose they are.`,
    );
  return { known, eventsWithNoEmail, sentence: sentences.join(" ") };
}

export type Step = {
  at: Date;
  text: string;
  /** Another try that failed. An outage of days has hundreds of the same. */
  failedTry?: { route: string; words: string; isReply: boolean } | undefined;
};

function tellSteps(
  { app, endedAt, pauses }: OutageOfApp,
  tries: Awaited<ReturnType<typeof findPausesAndChecks>>,
  presses: Awaited<ReturnType<typeof findPresses>>,
) {
  const steps: Step[] = tries.map(
    ({ at, kind, outcome, delivery, ...reply }) => {
      const route = `${delivery.route.sender.name} → ${app.name}`;
      if (kind === "normal")
        return {
          at,
          text: `${String(rules.failuresInARowBeforePause)} failed tries in a row. We paused ${route} and started holding its events.`,
        };
      // Its reason says whether it went out at all.
      if (outcome === "no_reply_recorded")
        return { at, text: `Another try of ${route}. ${reply.reason ?? ""}` };
      const words = replyInWords(reply);
      const isReply = reply.replyCode !== null;
      const failedTry =
        outcome === "failure" ? { route, words, isReply } : undefined;
      if (!isReply)
        return {
          at,
          text: `We tried ${route} again, and it failed: ${words}.`,
          failedTry,
        };
      const next =
        outcome === "success" ? " The events we held started going out." : "";
      return {
        at,
        text: `We tried ${route} again. The app's reply: ${words}.${next}`,
        failedTry,
      };
    },
  );
  for (const { startedAt, checkingStoppedAt, route } of pauses)
    for (const at of checkingStoppedAt)
      steps.push({
        at,
        text: `${route.sender.name} → ${app.name} had failed for ${howLong(at.getTime() - startedAt.getTime())}, so we stopped trying. Its events are saved.`,
      });
  for (const { at, button } of presses.restarts)
    steps.push({
      at,
      text:
        button === "resume"
          ? "You pressed Resume. The events we held started going out."
          : "You pressed Try now.",
    });
  for (const { startedAt } of presses.pauses)
    steps.push({
      at: startedAt,
      text: `You paused ${app.name}, and we stopped sending to it.`,
    });
  steps.sort((one, other) => one.at.getTime() - other.at.getTime());
  if (endedAt)
    steps.push({ at: endedAt, text: "Everything that waited was dealt with." });
  return steps;
}
