import { withTitles } from "./events.ts";
import type { PrismaClient } from "./generated/client.ts";
import { tellMessage } from "./outage-message.ts";
import { findOutage, findStillStuck, type Step } from "./outage.ts";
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
  const { app, startedAt, recoveredAt, lastReply } = outage;
  const [message, stillStuck, events] = await Promise.all([
    tellMessage(prisma, outage, timeZone),
    findStillStuck(prisma, outageId),
    withTitles(prisma, outage.events),
  ]);
  return {
    id: outage.id,
    app,
    startedAt,
    recoveredAt,
    endedAt: outage.endedAt,
    title: `${app.name}: ${recoveredAt ? fromTo(startedAt, recoveredAt, timeZone) : `${clock(startedAt, timeZone)} to now`}`,
    summary: `${app.name} ${recoveredAt ? `failed for ${howLong(outage.lastedMs)}` : "is failing"}.`,
    /** Whether a message was emailed, or why not. */
    message,
    /** How many events waited, and what became of them in this outage. */
    waited: outage.waited,
    delivered: outage.delivered,
    stuck: outage.stuck,
    waiting: outage.waiting,
    /** How many of the Stuck ones still are. */
    stillStuck: stillStuck.length,
    /** The IDs of those that a re-send would send. */
    resendable: stillStuck.flatMap(({ eventId, canBeResent }) =>
      canBeResent ? eventId : [],
    ),
    customers: outage.customers,
    lastReply: lastReply && replyInWords(lastReply),
    steps: foldSteps(outage.steps, timeZone),
    events,
  };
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
