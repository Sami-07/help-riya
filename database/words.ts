import { STATUS_CODES } from "node:http";

const DAY_MS = 86_400_000;

/** "1 event", "1,412 events" */
export const count = (number: number, thing: string) =>
  `${number.toLocaleString("en-IN")} ${thing}${number === 1 ? "" : "s"}`;

/** "minute", "5 minutes", for after "every" */
export const every = (seconds: number) =>
  howLong(seconds * 1000).replace(/^1 /, "");

/** "500 Internal Server Error", or why there was no reply. */
export const replyInWords = ({
  replyCode,
  reason,
}: {
  replyCode: number | null;
  reason: string | null;
}) =>
  replyCode === null
    ? (reason ?? "")
    : [replyCode, STATUS_CODES[replyCode]].join(" ").trim();

/** Whether an app that fails with this reply is called rate limited. */
export const isRateLimit = (reply: { replyCode: number | null } | null) =>
  reply?.replyCode === 429;

export const failingWord = (isRateLimited: boolean) =>
  isRateLimited ? "rate limited" : "failing";

/** "09:12", "yesterday 09:12" or "21 Dec 09:12" on the owner's clock. */
export const clock = (at: Date, timeZone: string | null) =>
  [day(at, timeZone), time(at, timeZone)].filter(Boolean).join(" ");

/** "at 09:12", "yesterday at 09:12" or "on 21 Dec at 09:12" */
export function atClock(at: Date, timeZone: string | null) {
  const its = day(at, timeZone);
  const isDate = its !== "" && its !== "yesterday";
  return `${isDate ? "on " : ""}${its} at ${time(at, timeZone)}`.trim();
}

/** "02:14 to 02:34", "yesterday 23:50 to 00:10" */
export function fromTo(from: Date, to: Date, timeZone: string | null) {
  const end = time(to, timeZone);
  const start = clock(from, timeZone);
  if (to.getTime() - from.getTime() < DAY_MS) return `${start} to ${end}`;
  // The time alone would read as one soon after the start.
  const endWithDay = clock(to, timeZone);
  return `${start} to ${endWithDay === end ? `today ${end}` : endWithDay}`;
}

/** "09:12" */
export const time = (at: Date, timeZone: string | null) =>
  at.toLocaleTimeString("en-GB", {
    timeZone: timeZone ?? "UTC",
    hour: "2-digit",
    minute: "2-digit",
  });

function day(at: Date, timeZone: string | null) {
  const zone = { timeZone: timeZone ?? "UTC" };
  const midnightUtc = (moment: Date) =>
    Date.parse(moment.toLocaleDateString("en-CA", zone));
  const daysAgo =
    (midnightUtc(new Date(Date.now())) - midnightUtc(at)) / DAY_MS;
  if (daysAgo === 0) return "";
  if (daysAgo === 1) return "yesterday";
  return at.toLocaleDateString("en-GB", {
    ...zone,
    day: "numeric",
    month: "short",
  });
}

/** "20 seconds", "1 hour 13 minutes", "3 days 2 hours" */
export function howLong(ms: number) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return count(seconds, "second");
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return count(minutes, "minute");
  const [large, largeUnit, small, smallUnit] =
    minutes < 24 * 60
      ? [Math.floor(minutes / 60), "hour", minutes % 60, "minute"]
      : [
          Math.floor(minutes / (24 * 60)),
          "day",
          Math.floor((minutes % (24 * 60)) / 60),
          "hour",
        ];
  return [
    count(large, largeUnit),
    ...(small > 0 ? [count(small, smallUnit)] : []),
  ].join(" ");
}
