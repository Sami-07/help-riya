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
