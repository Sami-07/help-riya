export function lastEvent(at: Date | null) {
  if (!at) return "no event yet";
  const minutes = Math.floor((Date.now() - at.getTime()) / 60_000);
  if (minutes < 1) return "last event just now";
  if (minutes < 60) return `last event ${count(minutes, "minute")} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `last event ${count(hours, "hour")} ago`;
  return `last event ${count(Math.floor(hours / 24), "day")} ago`;
}

const count = (number: number, unit: string) =>
  `${String(number)} ${unit}${number === 1 ? "" : "s"}`;
