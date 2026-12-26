import { isSendingAgain } from "./event.ts";
import { withTitles } from "./events.ts";
import type { DeliveryState, PrismaClient, Route } from "./generated/client.ts";
import { tellSenders } from "./home.ts";
import { findCodeLine } from "./merge.ts";
import { tellMessage } from "./outage-message.ts";
import {
  countResentSince,
  countStillStuck,
  findOutage,
  findResendable,
  tellSince,
  tellTimes,
  type Step,
} from "./outage.ts";
import { tellPace } from "./route.ts";
import { clock, count, failingWord, howLong, replyInWords } from "./words.ts";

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
  const { app, startedAt, recoveredAt, overAt, lastFailure } = outage;
  const [message, [stillStuck], resendable, resent, events, code, now, routes] =
    await Promise.all([
      tellMessage(prisma, outage, timeZone),
      countStillStuck(prisma, [outageId]),
      findResendable(prisma, outageId),
      countResentSince(prisma, outageId),
      withTitles(prisma, outage.events),
      findCodeLine(prisma, accountId, outageId),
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
      prisma.route.findMany({
        where: { appId: app.id, isOn: true },
        include: { sender: { select: { name: true } } },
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
    title: `${app.name}: ${tellTimes(outage, timeZone)}`,
    summary: tellState(outage, routes, timeZone),
    /** Whether a message was emailed, or why not. */
    message,
    /** How many events waited, and what became of them in this outage. */
    waited: outage.waited,
    delivered: outage.delivered,
    stuck: outage.stuck,
    waiting: outage.waiting,
    /** How many of the Stuck ones still are. They need her until they are re-sent. */
    stillStuck: stillStuck?.events ?? 0,
    /** The IDs of the Stuck ones that a re-send would send. */
    resendable,
    /** What became since of those that were re-sent. The numbers above stay as they were. */
    resentSince: tellResent(resent),
    customers: outage.customers,
    lastReply: lastFailure && replyInWords(lastFailure),
    code,
    steps: foldSteps(outage.steps, timeZone),
    /** The link to all of them. */
    openAll: `Open ${outage.waited === 1 ? "it" : `all ${outage.waited.toLocaleString("en-IN")}`} in Events`,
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

function tellState(
  outage: NonNullable<Awaited<ReturnType<typeof findOutage>>>,
  routes: (Route & { sender: { name: string } })[],
  timeZone: string | null,
) {
  const { app, overAt, lastedMs, pausesEndedAt, isPausedByOwner } = outage;
  if (overAt) return `${app.name} failed for ${howLong(lastedMs)}.`;
  const failing = failingWord(outage.isRateLimited);
  if (pausesEndedAt)
    return isPausedByOwner
      ? `${app.name} was ${failing}. You paused it, so we send it nothing until you press Resume.`
      : `${app.name} was ${failing}, and we are trying it again.`;
  const since = tellSince(outage, timeZone);
  if (isPausedByOwner)
    return `${since} You paused it, so we don't try it until you press Resume.`;
  const held = routes.filter(({ state }) => state === "paused");
  const stopped = held.filter(({ checkingStoppedAt }) => checkingStoppedAt);
  const tried = held.filter(({ checkingStoppedAt }) => !checkingStoppedAt);
  return [
    since,
    stopped.length > 0 &&
      `We have stopped trying${stopped.length < routes.length ? ` ${tellSenders(stopped)}` : ""}.`,
    tried.length > 0 && tellPace(tried, timeZone),
  ]
    .filter(Boolean)
    .join(" ");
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
