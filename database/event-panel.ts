import { STATUS_CODES } from "node:http";
import { customerOf, LARGEST_BODY_NAMED, titleOf } from "./event-title.ts";
import { headersOf, textOf } from "./event-text.ts";
import { findEvent, isSendingAgain } from "./event.ts";
import type { PrismaClient } from "./generated/client.ts";
import { isAddedByOurHosts } from "./host-headers.ts";
import { readJson } from "./json.ts";
import { rules } from "./rules.ts";
import { count } from "./words.ts";

type Event = NonNullable<Awaited<ReturnType<typeof findEvent>>>;
type Delivery = Event["deliveries"][number];
type Try = Delivery["tries"][number];
type Pause = { startedAt: Date; endedAt: Date | null };

/** An event of the account as its panel shows it: every try of each delivery in words, the payload and the headers. */
export async function findEventPanel(
  prisma: PrismaClient,
  accountId: string,
  eventId: string,
  timeZone: string,
) {
  const event = await findEvent(prisma, accountId, eventId);
  if (!event) return null;
  const { sender, type, body, receivedAt } = event;
  const since = {
    OR: [{ endedAt: null }, { endedAt: { gt: receivedAt } }],
  };
  const [pauses, ownerPauses] = await Promise.all([
    prisma.routePause.findMany({
      where: {
        routeId: { in: event.deliveries.map(({ routeId }) => routeId) },
        ...since,
      },
    }),
    prisma.ownerPause.findMany({
      where: {
        appId: { in: event.deliveries.map(({ appId }) => appId) },
        ...since,
      },
    }),
  ]);
  const bodyText = textOf(event);
  const namedBy =
    type !== null && body.length <= LARGEST_BODY_NAMED ? bodyText : null;
  const isJson = bodyText !== null && readJson(bodyText) !== undefined;
  const laidOut = isJson ? layOut(bodyText) : null;
  return {
    id: event.id,
    receivedAt,
    sender,
    type,
    title: titleOf(sender, type, namedBy),
    senderEventId: event.senderEventId,
    customer: customerOf(event, namedBy),
    deliveries: event.deliveries.map((delivery) => {
      const route = `${sender.name} → ${delivery.app.name}`;
      return {
        id: delivery.id,
        app: { id: delivery.app.id, name: delivery.app.name },
        route,
        isRouteOn: delivery.route.isOn,
        state: delivery.state,
        isSendingAgain: isSendingAgain(delivery),
        history: historyOf(
          delivery,
          {
            route,
            receivedAt,
            pauses: pauses.filter(
              ({ routeId }) => routeId === delivery.routeId,
            ),
            ownerPauses: ownerPauses.filter(
              ({ appId }) => appId === delivery.appId,
            ),
          },
          timeZone,
        ),
      };
    }),
    /** Null when the body is not text. */
    payload: laidOut ?? bodyText,
    isTooLongLaidOut: isJson && laidOut === null,
    /** As the sender sent them, without what our hosts added. */
    headers: headersOf(event).filter(({ name }) => !isAddedByOurHosts(name)),
  };
}

const told = (at: Date, words: string) => ({
  at,
  words,
  ms: null,
  replyText: null,
  isResult: false,
});

function historyOf(
  { app, state, tries, resentAt, finishedAt, earlierRuns }: Delivery,
  {
    route,
    receivedAt,
    pauses,
    ownerPauses,
  }: {
    route: string;
    receivedAt: Date;
    pauses: Pause[];
    ownerPauses: Pause[];
  },
  timeZone: string,
) {
  const time = new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone,
  });
  const lastRun = { resend: resentAt.length, state, finishedAt };
  const isDuring = (at: Date, { startedAt, endedAt }: Pause) =>
    startedAt <= at && (!endedAt || at < endedAt);
  const arrival = ownerPauses.some((pause) => isDuring(receivedAt, pause))
    ? [told(receivedAt, `Arrived while you had ${app.name} paused. Held.`)]
    : pauses.some((pause) => isDuring(receivedAt, pause))
      ? [told(receivedAt, `Arrived while ${route} was paused. Held.`)]
      : [];
  return [null, ...resentAt].flatMap((at, resend) => {
    const triesOfRun = tries.filter((one) => one.resend === resend);
    const run =
      earlierRuns.find((one) => one.resend === resend) ??
      (resend === lastRun.resend ? lastRun : undefined);
    const ranFrom = at ?? receivedAt;
    const held = pauses
      .filter(
        ({ startedAt }) =>
          ranFrom < startedAt &&
          (!run?.finishedAt || startedAt < run.finishedAt) &&
          // One that was on its way when the pause began is held only when it fails.
          !triesOfRun.some(
            (one) =>
              one.startedAt <= startedAt &&
              (one.finishedAt
                ? one.finishedAt > startedAt && one.outcome === "success"
                : one.outcome === null),
          ),
      )
      .map(({ startedAt }) =>
        told(
          startedAt,
          `Held. We paused ${route} after ${String(rules.failuresInARowBeforePause)} failed tries in a row.`,
        ),
      );
    const answered = triesOfRun.map((one, index) => ({
      at: one.startedAt,
      words: inWords(one, index),
      /** How long the app took to reply. */
      ms:
        one.finishedAt && one.replyCode !== null
          ? one.finishedAt.getTime() - one.startedAt.getTime()
          : null,
      /** Empty when the app replied with nothing, and null when it did not reply. */
      replyText: one.replyText,
      isResult: one.outcome === "success" || one.outcome === "failure",
    }));
    const failed = triesOfRun.filter(
      ({ outcome }) => outcome === "failure",
    ).length;
    return [
      ...(at ? [told(at, `Re-sent by you at ${time.format(at)}`)] : arrival),
      ...[...held, ...answered].sort(
        (one, other) => one.at.getTime() - other.at.getTime(),
      ),
      ...(run?.state === "stuck" && run.finishedAt
        ? [
            told(
              run.finishedAt,
              `Stuck. It failed ${count(failed, "time")}, so we stopped trying.`,
            ),
          ]
        : []),
      ...(run?.state === "not_sent" && run.finishedAt
        ? [
            told(
              run.finishedAt,
              `Not sent. You turned off ${route} at ${time.format(run.finishedAt)}.`,
            ),
          ]
        : []),
    ];
  });
}

function inWords(
  { outcome, replyCode, reason, finishedAt }: Try,
  index: number,
) {
  if (outcome === "no_reply_recorded" && reason) return reason;
  const name = `${nth(index + 1)} try`;
  if (!finishedAt) return `${name}: waiting for an answer`;
  const failed = outcome === "failure" ? "failed, " : "";
  if (replyCode === null) return `${name}: ${failed}${reason ?? "no answer"}`;
  const reply = [replyCode, STATUS_CODES[replyCode]].filter(Boolean).join(" ");
  return `${name}: ${failed}${reply}`;
}

const FIRST_ONES = ["First", "Second", "Third", "Fourth", "Fifth"];
const ordinals = new Intl.PluralRules("en", { type: "ordinal" });
const ENDINGS: Record<Intl.LDMLPluralRule, string> = {
  zero: "th",
  one: "st",
  two: "nd",
  few: "rd",
  many: "th",
  other: "th",
};

const nth = (number: number) =>
  FIRST_ONES[number - 1] ??
  `${String(number)}${ENDINGS[ordinals.select(number)]}`;

/**
 * Puts each value of a JSON text on its own line. Parsing it would change long numbers and drop repeated names. Null when
 * the spaces before its lines would make it more than 5 times as long, as with thousands of brackets inside each other.
 */
function layOut(json: string) {
  const longest = 100_000 + 5 * json.length;
  const parts =
    json.match(/"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\],:]|[^\s{}[\],:"]+/g) ?? [];
  let text = "";
  let depth = 0;
  const newLine = () => `\n${"  ".repeat(depth)}`;
  for (const [index, part] of parts.entries()) {
    if (part === "{" || part === "[") {
      depth += 1;
      text += part;
      if (!isEnd(parts[index + 1])) text += newLine();
    } else if (isEnd(part)) {
      depth -= 1;
      const before = parts[index - 1];
      if (before !== "{" && before !== "[") text += newLine();
      text += part;
    } else if (part === ",") text += part + newLine();
    else text += part === ":" ? ": " : part;
    if (text.length > longest) return null;
  }
  return text;
}

const isEnd = (part: string | undefined) => part === "}" || part === "]";
