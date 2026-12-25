/** "09:12", "09:12 tomorrow", "yesterday at 09:12" or "21 December at 09:12", in the owner's time zone. */
export function when(at: Date, timeZone: string | null, withSeconds = false) {
  const zone = { timeZone: timeZone ?? "UTC" };
  const time = at.toLocaleTimeString("en-GB", {
    ...zone,
    hour: "2-digit",
    minute: "2-digit",
    second: withSeconds ? "2-digit" : undefined,
  });
  const day = (moment: Date) => {
    const midnightUtc = moment.toLocaleDateString("en-CA", zone);
    return Date.parse(midnightUtc) / 86_400_000;
  };
  const daysAgo = day(new Date()) - day(at);
  if (daysAgo === 0) return time;
  if (daysAgo === -1) return `${time} tomorrow`;
  if (daysAgo === 1) return `yesterday at ${time}`;
  const date = at.toLocaleDateString("en-GB", {
    ...zone,
    day: "numeric",
    month: "long",
  });
  return `${date} at ${time}`;
}

/** "02:14 to 02:34", "yesterday at 23:50 to 00:10" or "02:14 to now" */
export function fromTo(from: Date, to: Date | null, timeZone: string | null) {
  if (!to) return `${when(from, timeZone)} to now`;
  const isLong = to.getTime() - from.getTime() >= 86_400_000;
  // The time alone would read as one soon after the start.
  const end = isLong
    ? when(to, timeZone)
    : when(to, timeZone).split(" ").at(-1);
  return `${when(from, timeZone)} to ${end ?? ""}`;
}

/** "20 seconds", "1 hour 13 minutes" or "3 days 2 hours" */
export function howLong(ms: number) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return count(seconds, "second");
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return count(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  const [large, small] =
    hours < 24
      ? [count(hours, "hour"), count(minutes % 60, "minute")]
      : [count(Math.floor(hours / 24), "day"), count(hours % 24, "hour")];
  return small.startsWith("0 ") ? large : `${large} ${small}`;
}

/** "at 09:12", "yesterday at 09:12" or "on 21 December at 09:12". */
export function happenedAt(at: Date, timeZone: string | null) {
  const text = when(at, timeZone);
  if (!text.includes(" ")) return `at ${text}`;
  return text.startsWith("yesterday") ? text : `on ${text}`;
}

/** "3 days", rounded down. */
export function timeSince(at: Date) {
  const minutes = Math.floor((Date.now() - at.getTime()) / 60_000);
  if (minutes < 60) return count(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return count(hours, "hour");
  return count(Math.floor(hours / 24), "day");
}

export const count = (number: number, unit: string) =>
  `${String(number)} ${unit}${number === 1 ? "" : "s"}`;
