import { STATUS_CODES } from "node:http";
import { customerOf, LARGEST_BODY_NAMED, titleOf } from "./event-title.ts";
import { findEvent } from "./event.ts";
import type { PrismaClient } from "./generated/client.ts";
import { readJson } from "./json.ts";

type Event = NonNullable<Awaited<ReturnType<typeof findEvent>>>;
type Delivery = Event["deliveries"][number];
type Try = Delivery["tries"][number];

/** An event of the account as its panel shows it: every try of each delivery in words, the payload and the headers. */
export async function findEventPanel(
  prisma: PrismaClient,
  accountId: string,
  eventId: string,
  timeZone: string,
) {
  const event = await findEvent(prisma, accountId, eventId);
  if (!event) return null;
  const { sender, type, body, bodyText, receivedAt } = event;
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
        history: historyOf(delivery, route, timeZone),
      };
    }),
    /** Null when the body is not text. */
    payload: laidOut ?? bodyText,
    isTooLongLaidOut: isJson && laidOut === null,
    headers: pairs(event.headers),
  };
}

/** Whether it was held, the pause of its route is over, and its app has not answered it since. */
export function isSendingAgain({
  number,
  state,
  app,
  route,
  resentAt,
  tries,
}: Pick<Delivery, "number" | "state" | "resentAt"> & {
  app: Pick<Delivery["app"], "pausedByOwnerAt">;
  route: Pick<
    Delivery["route"],
    "isOn" | "state" | "heldUpTo" | "pauseEndedAt"
  >;
  tries: Pick<Try, "finishedAt">[];
}) {
  const { heldUpTo, pauseEndedAt } = route;
  if (state !== "waiting" || !heldUpTo || !pauseEndedAt) return false;
  if (!route.isOn || route.state === "paused" || app.pausedByOwnerAt)
    return false;
  return (
    number <= heldUpTo &&
    !resentAt.some((at) => at > pauseEndedAt) &&
    !tries.some(({ finishedAt }) => finishedAt && finishedAt > pauseEndedAt)
  );
}

const NO_REPLY = { ms: null, replyText: null, isResult: false };

function historyOf(
  { state, tries, resentAt, finishedAt, earlierRuns }: Delivery,
  route: string,
  timeZone: string,
) {
  const time = new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone,
  });
  const lastRun = { resend: resentAt.length, state, finishedAt };
  return [null, ...resentAt].flatMap((at, resend) => [
    ...(at
      ? [
          {
            at,
            words: `Re-sent by you at ${time.format(at)}`,
            ...NO_REPLY,
          },
        ]
      : []),
    ...tries
      .filter((one) => one.resend === resend)
      .map((one, index) => ({
        at: one.startedAt,
        words: inWords(one, index),
        /** How long the app took to reply. */
        ms:
          one.finishedAt && one.replyCode !== null
            ? one.finishedAt.getTime() - one.startedAt.getTime()
            : null,
        replyText: one.replyText,
        isResult: one.outcome === "success" || one.outcome === "failure",
      })),
    ...[...earlierRuns, lastRun].flatMap(
      ({ resend: run, state, finishedAt }) =>
        run === resend && state === "not_sent" && finishedAt
          ? [
              {
                at: finishedAt,
                words: `Not sent. You turned off ${route} at ${time.format(finishedAt)}.`,
                ...NO_REPLY,
              },
            ]
          : [],
    ),
  ]);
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

function pairs(headers: Event["headers"]) {
  return (Array.isArray(headers) ? headers : []).flatMap((pair) => {
    const [name, value] = Array.isArray(pair) ? pair : [];
    return typeof name === "string" && typeof value === "string"
      ? [{ name, value }]
      : [];
  });
}
