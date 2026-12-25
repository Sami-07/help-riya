/** A moment as the owner's clock shows it, with its day unless that is today. */
export function when(at: Date, timeZone: string, withSeconds = false) {
  const time = at.toLocaleTimeString("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    second: withSeconds ? "2-digit" : undefined,
  });
  const now = new Date();
  const dayOf = (one: Date) =>
    Date.parse(one.toLocaleDateString("en-CA", { timeZone }));
  const daysAgo = (dayOf(now) - dayOf(at)) / 86_400_000;
  if (daysAgo === 0) return time;
  if (daysAgo === 1) return `yesterday ${time}`;
  const yearOf = (one: Date) => new Date(dayOf(one)).getUTCFullYear();
  const day = at.toLocaleDateString("en-GB", {
    timeZone,
    day: "numeric",
    month: "short",
    year: yearOf(at) === yearOf(now) ? undefined : "numeric",
  });
  return `${day} ${time}`;
}
