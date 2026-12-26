import { STATUS_CODES } from "node:http";
import {
  customerOf,
  LARGEST_BODY_NAMED,
  orderNumberOf,
  titleOf,
} from "./event-title.ts";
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
type Pause = {
  startedAt: Date;
  endedAt: Date | null;
  /** Whether it ended because the app answered a check. */
  isAnswered?: boolean;
};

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
  const ends = event.deliveries.flatMap(({ finishedAt }) => finishedAt ?? []);
  const isOver = ends.length === event.deliveries.length;
  const meanwhile = {
    startedAt: isOver
      ? { lte: new Date(Math.max(...ends.map(Number), Number(receivedAt))) }
      : undefined,
    OR: [{ endedAt: null }, { endedAt: { gt: receivedAt } }],
  };
  const [pauses, ownerPauses] = await Promise.all([
    prisma.routePause.findMany({
      where: {
        routeId: { in: event.deliveries.map(({ routeId }) => routeId) },
        ...meanwhile,
      },
    }),
    prisma.ownerPause.findMany({
      where: {
        appId: { in: event.deliveries.map(({ appId }) => appId) },
        ...meanwhile,
      },
    }),
  ]);
  const endedPauses = pauses.flatMap(({ routeId, startedAt, endedAt }) =>
    endedAt ? [{ routeId, during: { gte: startedAt, lte: endedAt } }] : [],
  );
  // Only inside the pauses. Outside them a busy sender has very many tries, and Postgres would read them all.
  const [answeredChecks, resumes] =
    endedPauses.length > 0
      ? await Promise.all([
          prisma.try.findMany({
            where: {
              kind: "check",
              outcome: "success",
              OR: endedPauses.map(({ routeId, during }) => ({
                routeId,
                finishedAt: during,
              })),
            },
            select: { routeId: true, startedAt: true, finishedAt: true },
          }),
          prisma.ownerRestart.findMany({
            where: {
              button: "resume",
              appId: { in: event.deliveries.map(({ appId }) => appId) },
              OR: endedPauses.map(({ during }) => ({ at: during })),
            },
            select: { appId: true, at: true },
          }),
        ])
      : [[], []];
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
    orderNumber: orderNumberOf(event, namedBy),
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
            pauses: pauses
              .filter(({ routeId }) => routeId === delivery.routeId)
              .map((pause) => ({
                ...pause,
                // A reply that came after she had paused the app did not end it. Her Resume did.
                isAnswered:
                  !resumes.some(
                    ({ appId, at }) =>
                      appId === delivery.appId &&
                      at >= pause.startedAt &&
                      pause.endedAt &&
                      at <= pause.endedAt,
                  ) &&
                  answeredChecks.some(
                    (check) =>
                      check.routeId === pause.routeId &&
                      check.startedAt >= pause.startedAt &&
                      check.finishedAt &&
                      pause.endedAt &&
                      check.finishedAt <= pause.endedAt,
                  ),
              })),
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
  aboutReply: null,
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
  const resentInWords = (at: Date) => {
    const pausedThen = [...ownerPauses, ...pauses].filter((pause) =>
      isDuring(at, pause),
    );
    const words = `Re-sent by you at ${time.format(at)}`;
    if (pausedThen.length === 0) return words;
    const isStill = pausedThen.some(({ endedAt }) => !endedAt);
    return `${words}. Held, because ${app.name} ${isStill ? "is not being sent to right now" : "was not being sent to at that time"}.`;
  };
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
    const lastPauseBefore = (at: Date) =>
      [...pauses, ...ownerPauses]
        .flatMap(({ startedAt, endedAt, isAnswered }) =>
          endedAt && ranFrom < endedAt && endedAt <= at
            ? [{ startedAt, endedAt, isAnswered }]
            : [],
        )
        .sort((a, b) => Number(a.endedAt) - Number(b.endedAt))
        .at(-1);
    let number = 0;
    const answered = triesOfRun.map((one, index) => {
      const before = triesOfRun[index - 1];
      const pause = lastPauseBefore(one.startedAt);
      // A pause gives a fresh 5 tries, so they are counted from the first again.
      number =
        pause && before && before.startedAt < pause.endedAt ? 1 : number + 1;
      // One that was on its way when the pause ended was not held by it.
      const wasHeld =
        pause &&
        // One that was lost with our worker has no end.
        (!before || (before.finishedAt ?? before.startedAt) <= pause.endedAt);
      const name =
        wasHeld && one.outcome === "success" && one.kind === "normal"
          ? pause.isAnswered
            ? "Sent when the app answered again"
            : `Sent after you pressed ${ownerPauses.some(({ endedAt }) => endedAt && pause.startedAt <= endedAt && endedAt <= pause.endedAt) ? "Resume" : "Send all"}`
          : `${nth(number)} try`;
      return {
        at: one.startedAt,
        words: inWords(one, name),
        /** How long the app took to reply. */
        ms:
          one.finishedAt && one.replyCode !== null
            ? one.finishedAt.getTime() - one.startedAt.getTime()
            : null,
        replyText: one.replyText || null,
        /** Why there is no text to show, when the app did reply. */
        aboutReply:
          one.replyCode === null || one.replyText
            ? null
            : one.replyText === ""
              ? "What the app sent back: nothing. Its reply was empty."
              : "What the app sent back could not be read.",
        isResult: one.outcome === "success" || one.outcome === "failure",
      };
    });
    return [
      ...(at ? [told(at, resentInWords(at))] : arrival),
      ...[...held, ...answered].sort(
        (one, other) => one.at.getTime() - other.at.getTime(),
      ),
      ...(run?.state === "stuck" && run.finishedAt
        ? [
            told(
              run.finishedAt,
              `Stuck. ${endInWords(triesOfRun)}, so we stopped trying.`,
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

/** A pause gives a fresh 5 tries, and a check uses up none of them, so only the last 5 made it stuck. */
function endInWords(tries: Try[]) {
  const used = tries
    .filter(({ kind }) => kind === "normal")
    .slice(-rules.triesPerDelivery);
  const failed = used.filter(({ outcome }) => outcome === "failure").length;
  const lost = used.length - failed;
  return lost === 0
    ? `It failed ${count(failed, "time")}`
    : `${String(failed)} of its ${String(used.length)} tries failed and ${String(lost)} ${lost === 1 ? "has" : "have"} no reply recorded`;
}

function inWords(
  { outcome, replyCode, reason, finishedAt }: Try,
  name: string,
) {
  if (outcome === "no_reply_recorded" && reason) return reason;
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
