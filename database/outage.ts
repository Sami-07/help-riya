import { STATUS_CODES } from "node:http";
import type {
  DeliveryState,
  Prisma,
  PrismaClient,
} from "./generated/client.ts";
import { rules } from "./rules.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const WITH_APP = {
  app: { select: { id: true, name: true } },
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

/** An outage of the account. */
export async function findOutage(
  prisma: PrismaClient,
  accountId: string,
  outageId: string,
) {
  const outage = await prisma.outage.findUnique({
    where: { id: outageId, app: { accountId } },
    include: WITH_APP,
  });
  return outage && read(prisma, outage);
}

/** The app's open outage, if any, and every outage it had in the last 24 hours, the newest first. */
export async function findOutages(
  prisma: PrismaClient,
  accountId: string,
  appId: string,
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
  const last24Hours = await Promise.all(
    outages.map((outage) => read(prisma, outage)),
  );
  const open = last24Hours.find(({ endedAt }) => endedAt === null) ?? null;
  return { open, last24Hours };
}

async function read(prisma: PrismaClient, outage: OutageOfApp) {
  const { startedAt, endedAt } = outage;
  const [events, tries] = await Promise.all([
    findWaited(prisma, outage),
    findPausesAndChecks(prisma, outage),
  ]);
  const count = (state: DeliveryState) =>
    events.filter(({ delivery }) => delivery.state === state).length;
  return {
    ...outage,
    lastedMs: (endedAt?.getTime() ?? Date.now()) - startedAt.getTime(),
    waited: events.length,
    delivered: count("delivered"),
    stuck: count("stuck"),
    waiting: count("waiting"),
    customers: countCustomers(events),
    /** What the app answered while it failed, not the answer that ended the outage. */
    lastReply: tries.findLast(({ outcome }) => outcome === "failure") ?? null,
    events,
    steps: tellSteps(outage, tries),
  };
}

/** The events that waited in the outage, the oldest first, each with its delivery to this app. */
async function findWaited(prisma: PrismaClient, { id }: OutageOfApp) {
  const event = {
    select: {
      id: true,
      receivedAt: true,
      type: true,
      senderEventId: true,
      customerEmail: true,
      sender: { select: { kind: true, name: true } },
    },
  } satisfies Prisma.EventDefaultArgs;
  const deliveries = await prisma.delivery.findMany({
    where: {
      OR: [
        { outageId: id },
        // Held as well, but its own job has not come up yet and nothing is written on it.
        { state: "waiting", route: { outageId: id, state: "paused" } },
      ],
    },
    select: {
      id: true,
      number: true,
      state: true,
      finishedAt: true,
      outageId: true,
      event,
      tries: { where: { outcome: null }, select: { id: true } },
    },
  });
  const earlierRuns = await prisma.earlierRun.findMany({
    where: { outageId: id },
    orderBy: { resend: "asc" },
    include: { delivery: { select: { number: true, event } } },
  });
  const runs = [
    ...earlierRuns.map(({ deliveryId, delivery, state, finishedAt }) => ({
      ...delivery,
      id: deliveryId,
      state,
      finishedAt,
    })),
    // One that was on its way when the route was paused is not held until its reply is here.
    ...deliveries.filter(
      ({ outageId, tries }) => outageId === id || tries.length === 0,
    ),
  ];
  // Of one that was re-sent and waited in the same outage again, the last run counts.
  const lastRuns = new Map(runs.map((run) => [run.id, run]));
  return [...lastRuns.values()]
    .sort((one, other) => one.number - other.number)
    .map(({ event, id, state, finishedAt }) => ({
      ...event,
      delivery: { id, state, finishedAt },
    }));
}

async function findPausesAndChecks(prisma: PrismaClient, { id }: OutageOfApp) {
  const tries = await prisma.try.findMany({
    where: {
      delivery: {
        OR: [{ outageId: id }, { earlierRuns: { some: { outageId: id } } }],
      },
      outcome: { not: null },
      OR: [{ pausedRoute: true }, { kind: "check" }],
    },
    select: {
      kind: true,
      resend: true,
      startedAt: true,
      finishedAt: true,
      outcome: true,
      replyCode: true,
      reason: true,
      replyText: true,
      delivery: {
        select: {
          route: { select: { sender: { select: { name: true } } } },
          outageId: true,
          resentAt: true,
          earlierRuns: { where: { outageId: id }, select: { resend: true } },
        },
      },
    },
  });
  return (
    tries
      // The other runs of the same delivery did not wait in this outage.
      .filter(
        ({ resend, delivery: { outageId, resentAt, earlierRuns } }) =>
          (outageId === id && resend === resentAt.length) ||
          earlierRuns.some((run) => run.resend === resend),
      )
      // One that was lost with our worker has no end.
      .map(({ delivery: { route }, ...one }) => ({
        ...one,
        delivery: { route },
        at: one.finishedAt ?? one.startedAt,
      }))
      .sort((one, other) => one.at.getTime() - other.at.getTime())
  );
}

function countCustomers(events: Awaited<ReturnType<typeof findWaited>>) {
  const emails = events
    .filter(({ sender }) => sender.kind !== "github")
    .map(({ customerEmail }) => customerEmail);
  const known = new Set(emails.filter((email) => email !== null)).size;
  const eventsWithNoEmail = emails.filter((email) => email === null).length;

  const sentences = [`${many(events.length, "event")} waited.`];
  if (known > 0)
    sentences.push(
      `${events.length === 1 ? "It belongs" : "They belong"} to ${eventsWithNoEmail > 0 ? "at least " : ""}${many(known, "customer")}.`,
    );
  if (eventsWithNoEmail > 0)
    sentences.push(
      eventsWithNoEmail === 1
        ? "1 event has no email, so we can't tell whose it is."
        : `${String(eventsWithNoEmail)} events have no email, so we can't tell whose they are.`,
    );
  return { known, eventsWithNoEmail, sentence: sentences.join(" ") };
}

function many(count: number, thing: string) {
  return `${String(count)} ${thing}${count === 1 ? "" : "s"}`;
}

function tellSteps(
  { app, endedAt }: OutageOfApp,
  tries: Awaited<ReturnType<typeof findPausesAndChecks>>,
) {
  const steps = tries.map(({ at, kind, outcome, delivery, ...reply }) => {
    const route = `${delivery.route.sender.name} → ${app.name}`;
    if (kind === "normal")
      return {
        at,
        text: `${String(rules.failuresInARowBeforePause)} failed tries in a row. We paused ${route} and started holding its events.`,
      };
    // Its reason says whether it went out at all.
    if (outcome === "no_reply_recorded")
      return { at, text: `Another try of ${route}. ${reply.reason ?? ""}` };
    const { replyCode, reason } = reply;
    const inWords =
      replyCode === null
        ? reason
        : [replyCode, STATUS_CODES[replyCode]].join(" ").trim();
    const next =
      outcome === "success" ? " The events we held started going out." : "";
    return {
      at,
      text: `We tried ${route} again. The app's reply: ${inWords ?? ""}.${next}`,
    };
  });
  if (endedAt)
    steps.push({ at: endedAt, text: "Everything that waited was dealt with." });
  return steps;
}
