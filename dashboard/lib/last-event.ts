import { timeSince } from "./time";

export function lastEvent(at: Date | null) {
  if (!at) return "no event yet";
  if (Date.now() - at.getTime() < 60_000) return "last event just now";
  return `last event ${timeSince(at)} ago`;
}
