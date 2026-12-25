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
      -- Also one that is off: it leaves the outage when all its events are cleared.
      and not exists (select from "Route" where "outageId" = outage.id)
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
  const [counts, answers, customers, events, tries, presses] =
    await Promise.all([
      countWaited(prisma, [outageId]),
      findAnswers(prisma, [outageId]),
      countCustomers(prisma, [outageId]),
      findWaited(prisma, outageId, eventsAtMost),
      findPausesAndChecks(prisma, outageId),
      findPresses(prisma, outage),
    ]);
  const told = tell(outage, counts, answers);
  return {
    ...told,
    customers: tellCustomers(told.waited, customers),
    /** What the app answered while it failed, not the answer that ended the outage. */
    lastReply: tries.findLast(({ outcome }) => outcome === "failure") ?? null,
    events,
    steps: tellSteps(outage, tries, presses),
  };
}

/** The open outages of the account's apps, or of one of them, and those that ended in the last 24 hours, the newest first. */
export async function findOutages(
  prisma: PrismaClient,
  accountId: string,
  appId?: string,
) {
  const outages = await prisma.outage.findMany({
    where: {
      app: { id: appId, accountId },
      OR: [
        { endedAt: null },
        { endedAt: { gte: new Date(Date.now() - DAY_MS) } },
      ],
    },
    orderBy: { pausedAt: "desc" },
    include: WITH_APP,
  });
  const ids = outages.map(({ id }) => id);
  const [counts, answers] = await Promise.all([
    countWaited(prisma, ids),
    findAnswers(prisma, ids),
  ]);
  return outages.map((outage) => tell(outage, counts, answers));
}

/** The newest outage of the app, however long ago, without what waited in it. */
export async function findLastOutage(prisma: PrismaClient, appId: string) {
  const outage = await prisma.outage.findFirst({
    where: { appId },
    orderBy: { pausedAt: "desc" },
    include: WITH_APP,
  });
  return outage && tell(outage, [], await findAnswers(prisma, [outage.id]));
}

function tell(
  { pauses, ...outage }: OutageOfApp,
  counts: Awaited<ReturnType<typeof countWaited>>,
  answers: Awaited<ReturnType<typeof findAnswers>>,
) {
  const {
    waited = 0,
    delivered = 0,
    stuck = 0,
    waiting = 0,
  } = counts.find(({ outageId }) => outageId === outage.id) ?? {};
  const pausesEndedAt = latest(pauses.map(({ endedAt }) => endedAt));
  const ofRoutes = answers.filter(({ outageId }) => outageId === outage.id);
  const hasAnswered =
    pausesEndedAt !== null &&
    ofRoutes.some(({ answeredAt }) => answeredAt) &&
    ofRoutes.every(
      ({ answeredAt, isTurnedOff }) =>
        answeredAt || isTurnedOff || outage.endedAt,
    );
  const recoveredAt = hasAnswered
    ? latest(
        ofRoutes.map(
          ({ answeredAt, pauseEndedAt }) => answeredAt ?? pauseEndedAt,
        ),
      )
    : // An outage from before the pauses were kept has none.
      pauses.length === 0
      ? outage.endedAt
      : null;
  const overAt = recoveredAt ?? outage.endedAt;
  return {
    ...outage,
    /** When the last pause of its routes ended. A Resume ends one too, whether the app works or not. */
    pausesEndedAt,
    /** When the app answered again. Events that waited can still be on their way after that. */
    recoveredAt,
    /** Every sender whose events were held got through again. Not so when the owner turned one off before that. */
    isAllAnswered:
      recoveredAt !== null && ofRoutes.every(({ answeredAt }) => answeredAt),
    /** The same, or the end of an outage in which it never answered again. */
    overAt,
    /** How long the app failed. */
    lastedMs: (overAt?.getTime() ?? Date.now()) - outage.startedAt.getTime(),
    waited,
    delivered,
    stuck,
    waiting,
  };
}

/** The latest of these times, or null when there is none or one of them is still to come. */
export const latest = (times: (Date | null)[]) =>
  times.length === 0 || times.includes(null)
    ? null
    : new Date(Math.max(...times.map(Number)));

/** Each route of these outages, and when its app first answered an event of it after its last pause there began. */
function findAnswers(prisma: PrismaClient, outageIds: string[]) {
  return prisma.$queryRaw<
    {
      outageId: string;
      isTurnedOff: boolean;
      pauseEndedAt: Date | null;
      answeredAt: Date | null;
    }[]
  >`
    select pause."outageId", pause."endedAt" as "pauseEndedAt",
      -- Its owner may have turned it on again since.
      coalesce(route."turnedOffAt" >= pause."endedAt", false) as "isTurnedOff", (
      select min("finishedAt") from "Try"
      where "routeId" = route.id and outcome = 'success' and "finishedAt" >= pause."startedAt"
        and "finishedAt" <= coalesce(outage."endedAt", 'infinity')
        and "finishedAt" <= case when route."turnedOffAt" >= pause."endedAt" then route."turnedOffAt" else 'infinity' end
        -- One that was on its way when the pause began says nothing about the app since.
        and (kind = 'check' or "finishedAt" >= pause."endedAt")
    ) as "answeredAt"
    from (
      select distinct on ("outageId", "routeId") * from "RoutePause"
      where "outageId" = any(${outageIds}::uuid[]) order by "outageId", "routeId", "startedAt" desc
    ) pause
    join "Route" route on route.id = pause."routeId" join "Outage" outage on outage.id = pause."outageId"`;
}

/** The runs that waited in these outages. Of an event that waited in one of them twice, the last run counts. */
const waitedIn = (outageIds: string[]) => Prisma.sql`
  select "outageId", id, "eventId", number, state, "finishedAt", null::int as resend
  from "Delivery" where "outageId" = any(${outageIds}::uuid[])
  union all
  (select distinct on ("outageId", id) * from (
    select run."outageId", id, "eventId", number, run.state, run."finishedAt", run.resend
    from "EarlierRun" run join "Delivery" delivery on id = "deliveryId"
    where run."outageId" = any(${outageIds}::uuid[]) and delivery."outageId" is distinct from run."outageId"
    union all
    -- Held as well, but its own job has not come up yet and nothing is written on it. One that was on its way when the
    -- route was paused is not held until its reply is here.
    select route."outageId", delivery.id, "eventId", number, delivery.state, "finishedAt", cardinality("resentAt")
    from "Route" route join "Delivery" delivery on "routeId" = route.id and delivery.state = 'waiting'
    where route."outageId" = any(${outageIds}::uuid[]) and route.state = 'paused'
      and delivery."outageId" is distinct from route."outageId"
      and not exists (select from "Try" where "deliveryId" = delivery.id and outcome is null)
  ) run
  order by "outageId", id, resend desc nulls last)`;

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

/** The events that got Stuck in these outages, still are, and can be re-sent because their sender is on for the app. */
export function findResendable(prisma: PrismaClient, outageIds: string[]) {
  return prisma.$queryRaw<{ outageId: string; eventId: string }[]>`
    select run."outageId", delivery."eventId"
    from (
      select "outageId", id from "Delivery" where "outageId" = any(${outageIds}::uuid[]) and state = 'stuck'
      union
      select "outageId", "deliveryId" from "EarlierRun" where "outageId" = any(${outageIds}::uuid[]) and state = 'stuck'
    ) run
    join "Delivery" delivery on delivery.id = run.id and delivery.state = 'stuck'
    join "Route" route on route.id = delivery."routeId" and route."isOn"`;
}

/** How the events that were re-sent after they had waited in the outage are now. */
export function countResentSince(prisma: PrismaClient, outageId: string) {
  return prisma.$queryRaw<{ state: DeliveryState; events: number }[]>`
    select state, count(*)::int as events from "Delivery" delivery
    where id in (select "deliveryId" from "EarlierRun" where "outageId" = ${outageId}::uuid)
      and "outageId" is distinct from ${outageId}::uuid
    group by state order by state`;
}

/** The place of an event among all that waited in the outage, the newest first, and the events next to it. */
export async function findBesideInOutage(
  prisma: PrismaClient,
  outageId: string,
  eventId: string,
) {
  const [found] = await prisma.$queryRaw<
    {
      place: number;
      count: number;
      newer: string | null;
      older: string | null;
    }[]
  >`
    select place, count, newer, older from (
      select "eventId", (row_number() over newest_first)::int as place, (count(*) over ())::int as count,
        lag("eventId") over newest_first as newer, lead("eventId") over newest_first as older
      from (${waitedIn([outageId])}) run window newest_first as (order by number desc)
    ) run where "eventId" = ${eventId}::uuid`;
  return found ?? null;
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
