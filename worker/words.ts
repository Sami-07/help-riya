import { STATUS_CODES } from "node:http";
import { rules } from "database/rules";
import { failingWord, isRateLimit } from "database/words";

const REPLY_CHARACTERS_SHOWN = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

export type Facts = {
  app: string;
  timeZone: string | null;
  hasRealInbox: boolean;
  now: Date;
};
export type Reply = {
  replyCode: number | null;
  reason: string | null;
  replyText: string | null;
};
type Failure = Facts & {
  since: Date;
  /** The sender of each event that is waiting. */
  waiting: string[];
  lastReply: Reply | null;
};
type Checked = Failure & {
  secondsBetweenChecks: number;
  /** When we try next, while that waits longer than usual because the app asked for it. */
  waitsUntil: Date | null;
  stillTried: string[];
  /** The senders that we have stopped trying while we still try the others. */
  stopped: string[];
};

/**
 * `onlyFrom` names the senders that fail while the others get through. `tookSome` is for an app that took a delivery of
 * the failing senders after the first of the failures. With `joinedLater` one of them began to fail after the app did.
 */
export function failingWords(
  facts: Checked & {
    onlyFrom: string[];
    tookSome: boolean;
    /** Empty unless code was merged shortly before the app began to fail. */
    codeLine: string;
    joinedLater: boolean;
  },
) {
  const { app, since, now, waiting, onlyFrom, tookSome, joinedLater } = facts;
  const from = onlyFrom.length > 0 ? ` from ${list(onlyFrom)}` : "";
  const time = `since ${clock(since, facts)}, for ${howLong(since, now)} now.`;
  const isRateLimited = isRateLimit(facts.lastReply);
  const failing = failingWord(isRateLimited);
  const failed = `has failed ${tookSome ? "deliveries" : "every delivery"}${from}`;
  return {
    subject: `[Action needed] ${app} is ${failing}. ${areWaiting(waiting)}`,
    paragraphs: [
      from && joinedLater
        ? `${app} has been ${failing} ${time} Right now it fails deliveries${from}.`
        : isRateLimited
          ? `${app} has been ${failing} ${time} It ${failed}.`
          : `${app} ${failed} ${time}`,
      lines(
        `${areWaiting(waiting)}${waiting.length > 0 ? `: ${bySender(waiting)}` : ""}.`,
        lastReplyIs(facts.lastReply),
        facts.codeLine,
      ),
      ...weGoOn(facts),
    ],
  };
}

export function stillFailingWords(facts: Checked) {
  const { app, since, waiting } = facts;
  const isStill = `${app} is still ${failingWord(isRateLimit(facts.lastReply))}`;
  return {
    subject: `[Action needed] ${isStill}`,
    paragraphs: [
      `${isStill}, since ${clock(since, facts)}. ${areWaiting(waiting)}.`,
      lines(thatIs(waiting), lastReplyIs(facts.lastReply)),
      ...weGoOn(facts),
    ],
  };
}

export function stoppedTryingWords(facts: Failure) {
  const { app, since, now, waiting } = facts;
  const failed = `${app} has failed for ${howLong(since, now)} and we have stopped trying`;
  return {
    subject: `[Action needed] ${failed}`,
    paragraphs: [
      `${failed}. ${are(waiting.length, "saved")}. Press Resume when the app is fixed.`,
      lines(thatIs(waiting), lastReplyIs(facts.lastReply)),
      "New events are still saved. When you press Resume, we will send everything that is saved.",
    ],
  };
}

export function workingAgainWords(
  facts: Facts & {
    since: Date;
    waited: number;
    delivered: number;
    stuck: number;
    /** Those that the owner has re-sent. */
    waiting: number;
    notSent: number;
  },
) {
  const { app, since, waited, delivered, stuck, waiting, notSent } = facts;
  const isWorking = `${app} is working again`;
  const counts = [
    `${String(delivered)} delivered`,
    stuck > 0 && `${String(stuck)} ${stuck === 1 ? "is" : "are"} stuck`,
    waiting > 0 && `${String(waiting)} ${waiting === 1 ? "is" : "are"} waiting`,
    notSent > 0 &&
      `${String(notSent)} ${notSent === 1 ? "was" : "were"} not sent`,
  ]
    .filter(Boolean)
    .join(", ");
  const isAll = delivered === waited;
  return {
    subject: `[Resolved] ${isWorking}. ${isAll ? (waited === 1 ? "1 event delivered" : `All ${String(waited)} events delivered`) : counts}`,
    paragraphs: [
      `${isWorking} since ${clock(since, facts)}. ${
        isAll
          ? waited === 1
            ? "The 1 waiting event was delivered."
            : `All ${String(waited)} waiting events were delivered.`
          : `${counts}.`
      }${stuck === 0 && waiting === 0 ? " Nothing needs you." : ""}`,
      stuck > 0 &&
        `${stuck === 1 ? "The stuck event" : "Each stuck event"} failed ${times()} and we stopped trying. Re-send ${stuck === 1 ? "it" : "them"} in Catchup when the app is ready.`,
      waiting > 0 &&
        `You re-sent the waiting ${waiting === 1 ? "event" : "events"}.`,
      notSent > 0 &&
        "The events that were not sent came from a sender you turned off for this app.",
    ].filter((text) => text !== false),
  };
}

export function stuckEventsWords(
  facts: Facts & { stuck: number; isFirst: boolean; lastReply: Reply | null },
) {
  const { app, stuck, isFirst } = facts;
  const events = `${many(stuck)} to ${app}`;
  const areStuck = `${events} ${stuck === 1 ? "is" : "are"} stuck`;
  const failed = `failed ${times()} and we stopped trying`;
  return {
    subject: `[Action needed] ${areStuck}`,
    paragraphs: [
      [
        isFirst
          ? `${events} ${failed}.`
          : `${areStuck}. ${stuck === 1 ? "It" : "Each"} ${failed}.`,
        `More events may get stuck after ${stuck === 1 ? "this one" : "these"}. We will not message you about them again for 24 hours. See the current list here.`,
      ].join(" "),
      lastReplyIs(facts.lastReply),
      `${stuck === 1 ? "The event is" : "The events are"} saved. Re-send ${stuck === 1 ? "it" : "them"} in Catchup when the app is ready.`,
    ].filter((text) => text !== ""),
  };
}

export function pausedByOwnerWords(
  facts: Facts & { pausedAt: Date; waiting: string[] },
) {
  const { app, pausedAt, waiting } = facts;
  const day = dayOf(pausedAt, facts);
  return {
    subject: `[Action needed] You paused ${app} and it is still paused`,
    paragraphs: [
      `You paused ${app} ${day && `on ${day} `}at ${timeOf(pausedAt, facts)} and it is still paused. ${areWaiting(waiting)}. Press Resume to send ${waiting.length === 0 ? "to it again" : waiting.length === 1 ? "it" : "them"}.`,
      lines(
        thatIs(waiting),
        `New events are saved, and we send nothing to ${app} until you press Resume.`,
      ),
    ],
  };
}

function weGoOn(facts: Checked) {
  const { secondsBetweenChecks, waitsUntil, stillTried, stopped } = facts;
  const [tried, from] =
    stopped.length > 0
      ? [` ${list(stillTried)}`, ` from ${list(stillTried)}`]
      : ["", ""];
  const pace = waitsUntil
    ? `The app asked us to wait. We try${tried} again at ${timeOf(waitsUntil, facts)}.`
    : `We are still trying${tried} every ${every(secondsBetweenChecks)}.`;
  return [
    `${pace} When the app answers, we will send everything that is waiting${from}. You do not need to re-send anything.`,
    ...(stopped.length > 0
      ? [
          `We have stopped trying ${list(stopped)}. ${stopped.length === 1 ? "Its" : "Their"} events are saved. Press Resume when the app is fixed.`,
        ]
      : []),
    `We will ${facts.hasRealInbox ? "email you" : "post a message here"} when it is working again.`,
  ];
}

function lastReplyIs(reply: Reply | null) {
  if (!reply) return "";
  const { replyCode, reason, replyText } = reply;
  const code = `${String(replyCode)} ${STATUS_CODES[replyCode ?? 0] ?? ""}`;
  const shown = cut(replyText ?? "");
  const inWords =
    reason === null
      ? `${code.trim()}${shown === "" ? "" : `, ${shown}`}`
      : cut(reason);
  return `Last reply from the app: ${inWords}.`;
}

/** One line of at most 100 characters, without the full stop that comes after it anyway. */
function cut(text: string) {
  const line = text.replaceAll(/\s+/g, " ").trim();
  const letters = Array.from(line);
  return letters.length > REPLY_CHARACTERS_SHOWN
    ? `${letters.slice(0, REPLY_CHARACTERS_SHOWN).join("")}…`
    : line.replace(/\.$/, "");
}

const lines = (...texts: string[]) =>
  texts.filter((text) => text !== "").join("\n");

const list = (senders: string[]) =>
  new Intl.ListFormat("en-GB").format(senders);

const many = (events: number) =>
  `${String(events)} event${events === 1 ? "" : "s"}`;

const are = (events: number, state: string) =>
  events === 0
    ? `No events are ${state}`
    : `${many(events)} ${events === 1 ? "is" : "are"} ${state}`;

const areWaiting = (events: string[]) => are(events.length, "waiting");

/** "6 from Stripe, 5 from Shopify, 3 from GitHub" */
function bySender(senders: string[]) {
  const counts = new Map<string, number>();
  for (const sender of senders)
    counts.set(sender, (counts.get(sender) ?? 0) + 1);
  return [...counts]
    .toSorted(
      ([name, count], [other, otherCount]) =>
        otherCount - count || name.localeCompare(other),
    )
    .map(([name, count]) => `${String(count)} from ${name}`)
    .join(", ");
}

const thatIs = (senders: string[]) =>
  senders.length === 0 ? "" : `That is ${bySender(senders)}.`;

const times = () => `${String(rules.triesPerDelivery)} times`;

const UNITS = [
  ["day", 24 * 60 * 60],
  ["hour", 60 * 60],
  ["minute", 60],
  ["second", 1],
] as const;

/** "30 minutes", rounded down to whole ones of the largest unit that fits. */
function inUnits(seconds: number) {
  const [unit, size] = UNITS.find(([, size]) => seconds >= size) ?? UNITS[3];
  const count = Math.floor(seconds / size);
  return `${String(count)} ${unit}${count === 1 ? "" : "s"}`;
}

const howLong = (since: Date, now: Date) =>
  inUnits((now.getTime() - since.getTime()) / 1000);

/** "minute", "5 minutes" */
const every = (seconds: number) => inUnits(seconds).replace(/^1 /, "");

/** "02:00", and "Tuesday 02:00" or "21 December 02:00" when that was not today. */
const clock = (at: Date, facts: Facts) =>
  [dayOf(at, facts), timeOf(at, facts)].filter((text) => text !== "").join(" ");

function timeOf(at: Date, { timeZone }: Facts) {
  const time = at.toLocaleTimeString("en-GB", {
    timeZone: timeZone ?? "UTC",
    hour: "2-digit",
    minute: "2-digit",
  });
  return timeZone === null ? `${time} UTC` : time;
}

function dayOf(at: Date, { now, timeZone }: Facts) {
  const zone = { timeZone: timeZone ?? "UTC" };
  const midnightUtc = (moment: Date) =>
    Date.parse(moment.toLocaleDateString("en-CA", zone));
  const daysAgo = (midnightUtc(now) - midnightUtc(at)) / DAY_MS;
  if (daysAgo === 0) return "";
  return at.toLocaleDateString("en-GB", {
    ...zone,
    ...(daysAgo < 7 ? { weekday: "long" } : { day: "numeric", month: "long" }),
  });
}
