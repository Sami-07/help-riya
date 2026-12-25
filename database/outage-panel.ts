import { isSendingAgain } from "./event-panel.ts";
import { withTitles } from "./events.ts";
import type { DeliveryState, PrismaClient } from "./generated/client.ts";
import { findCodeLine } from "./merge.ts";
import { tellMessage } from "./outage-message.ts";
import {
  countResentSince,
  findOutage,
  findResendable,
  type Step,
} from "./outage.ts";
import { count, fromTo, clock, howLong, replyInWords } from "./words.ts";

/** An outage of the account as its panel shows it, with the newest of the events that waited in it. */
export async function findOutagePanel(
  prisma: PrismaClient,
  accountId: string,
  outageId: string,
  timeZone: string | null,
  eventsAtMost: number,
) {
  const outage = await findOutage(prisma, accountId, outageId, eventsAtMost);
  if (!outage) return null;
  const { app, startedAt, recoveredAt, overAt, lastReply } = outage;
  const [message, resendable, resent, events, code, now] = await Promise.all([
    tellMessage(prisma, outage, timeZone),
    findResendable(prisma, [outageId]),
    countResentSince(prisma, outageId),
    withTitles(prisma, outage.events),
    findCodeLine(prisma, accountId, outageId, "startedAt"),
    prisma.delivery.findMany({
      where: { id: { in: outage.events.map(({ delivery }) => delivery.id) } },
      select: {
        id: true,
        number: true,
        state: true,
        resentAt: true,
        app: { select: { pausedByOwnerAt: true } },
        route: true,
        tries: { select: { finishedAt: true } },
      },
    }),
  ]);
  const nowOf = new Map(now.map((delivery) => [delivery.id, delivery]));
  return {
    id: outage.id,
    app,
    startedAt,
    recoveredAt,
    overAt,
    endedAt: outage.endedAt,
    title: `${app.name}: ${overAt ? fromTo(startedAt, overAt, timeZone) : `${clock(startedAt, timeZone)} to now`}`,
    summary: `${app.name} ${overAt ? `failed for ${howLong(outage.lastedMs)}` : outage.pausesEndedAt ? "was failing, and we are trying it again" : "is failing"}.`,
    /** Whether a message was emailed, or why not. */
    message,
    /** How many events waited, and what became of them in this outage. */
    waited: outage.waited,
    delivered: outage.delivered,
    stuck: outage.stuck,
    waiting: outage.waiting,
    /** The IDs of the Stuck ones that a re-send would send. */
    resendable: resendable.map(({ eventId }) => eventId),
    /** What became since of those that were re-sent. The numbers above stay as they were. */
    resentSince: tellResent(resent),
    customers: outage.customers,
    lastReply: lastReply && replyInWords(lastReply),
    code,
    steps: foldSteps(outage.steps, timeZone),
    events: events.map((event) => {
      const delivery = nowOf.get(event.delivery.id);
      return {
        ...event,
        /** As it is now, also when it was re-sent after the outage. */
        state: delivery?.state ?? event.delivery.state,
        isSendingAgain: delivery !== undefined && isSendingAgain(delivery),
      };
    }),
  };
}

const STATES: Record<DeliveryState, string> = {
  waiting: "waiting",
  delivered: "delivered",
  stuck: "stuck",
  not_sent: "not sent",
};

/** "2 of them were re-sent since: 1 delivered, 1 stuck." */
function tellResent(resent: { state: DeliveryState; events: number }[]) {
  const all = resent.reduce((sum, { events }) => sum + events, 0);
  if (all === 0) return "";
  const states = resent.map(
    ({ state, events }) => `${events.toLocaleString("en-IN")} ${STATES[state]}`,
  );
  return `${all.toLocaleString("en-IN")} of them ${all === 1 ? "was" : "were"} re-sent since: ${states.join(", ")}.`;
}

/** Tries that failed in the same way, with nothing else in between, are told once with their number. */
function foldSteps(steps: Step[], timeZone: string | null) {
  const told: { step: Step; times: number; until: Date }[] = [];
  let inARow = new Map<string, (typeof told)[number]>();
  for (const step of steps) {
    const same = step.failedTry && inARow.get(step.text);
    if (same) {
      same.times += 1;
      same.until = step.at;
      continue;
    }
    if (!step.failedTry) inARow = new Map();
    const one = { step, times: 1, until: step.at };
    if (step.failedTry) inARow.set(step.text, one);
    told.push(one);
  }
  return told.map(({ step: { at, text, failedTry }, times, until }) => {
    if (!failedTry || times === 1) return { at, text };
    const { route, words, isReply } = failedTry;
    const reply = isReply
      ? `The app's reply each time: ${words}.`
      : `Each try failed: ${words}.`;
    return {
      at,
      text: `We tried ${route} again ${count(times, "time")}, until ${clock(until, timeZone)}. ${reply}`,
    };
  });
}
