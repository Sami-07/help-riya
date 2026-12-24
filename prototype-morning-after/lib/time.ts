const IST = 330 * 60_000;
const DAY = 86_400_000;

const format = (options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hourCycle: "h23", ...options });

const HM = format({ hour: "2-digit", minute: "2-digit" });
const HMS = format({ hour: "2-digit", minute: "2-digit", second: "2-digit" });
const DATE = format({ weekday: "long", day: "numeric", month: "long" });

export const at = (hour: number, minute: number, second = 0, day = 24) =>
  Date.UTC(2026, 11, day, hour, minute, second) - IST;

export const hm = (t: number) => HM.format(t);
export const hms = (t: number) => HMS.format(t);
export const date = (t: number) => DATE.format(t);

const dayIndex = (t: number) => Math.floor((t + IST) / DAY);

export function when(t: number, now: number) {
  const days = dayIndex(now) - dayIndex(t);
  if (days === 0) return hm(t);
  if (days === 1) return `yesterday ${hm(t)}`;
  return `${date(t)} ${hm(t)}`;
}

export function span(ms: number) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  if (minutes < 120 && minutes % 60 !== 0) return `1 hour ${minutes - 60} minutes`;
  const hours = Math.round(minutes / 60);
  return `${hours} hour${hours === 1 ? "" : "s"}`;
}

export const ago = (t: number, now: number) => `${span(now - t)} ago`;
