import type { findApp } from "database/app";
import { failingWord } from "database/words";
import { count, timeSince, when } from "./time.ts";

export type App = NonNullable<Awaited<ReturnType<typeof findApp>>>;
type Route = App["routes"][number];

/** The first line of the app's page. */
export function tellState(app: App, timeZone: string | null) {
  const { state, since, workingSince, routes, last24Hours } = app;
  if (state === "paused_by_owner")
    return `Paused by you${tellSince(since, timeZone)}.`;
  const failing = `${app.isRateLimited ? "Rate limited" : "Failing"}${tellSince(since, timeZone)}.`;
  if (state === "failing")
    return [
      failing,
      sharedPace(
        routes.filter(({ state }) => state === "paused"),
        timeZone,
      ),
    ]
      .filter(Boolean)
      .join(" ");
  // After a Resume, until the app answers.
  if (!workingSince) return failing;
  return `Working${tellSince(workingSince, timeZone)}.${last24Hours.hasFailedTry ? "" : " No failed delivery in the last 24 hours."}`;
}

const tellSince = (at: Date | null, timeZone: string | null) =>
  at ? ` since ${when(at, timeZone)}` : "";

/** What was held goes out, or nothing has shown yet that the app works again. */
export const isSendingAgain = ({ state, workingSince, routes }: App) =>
  state === "working" &&
  (!workingSince || routes.some(({ isSendingAgain }) => isSendingAgain));

/** When we still try one of its senders, it is Failing. */
export const hasStoppedTrying = ({ state, routes }: App) =>
  state === "failing" &&
  routes.every((route) => route.state === "sending" || route.checkingStoppedAt);

export const tellStoppedTrying = (app: App) =>
  hasStoppedTrying(app) && app.since
    ? `${app.name} has failed for ${timeSince(app.since)} and we have stopped trying. ${areSaved(app.held)}`
    : null;

export const tellResume = ({ state, held }: App) =>
  state === "failing"
    ? "Send all"
    : held > 0
      ? `Resume and send ${held.toLocaleString("en-IN")}`
      : "Resume";

/** What the buttons of a failing app do. */
export function tellButtons({ routes }: App) {
  const failing = routes.filter(({ state }) => state === "paused");
  return `Try now sends one waiting event${failing.length > 1 ? ` from each ${failingWord(failing.every(({ isRateLimited }) => isRateLimited))} sender` : ""} to see if the app works again. Send all sends every waiting event now. Pause stops everything we send to this app until you resume.`;
}

/** How many of its stuck events can be re-sent. The app gets nothing from a sender that is off. */
export const countStuckToResend = ({ routes }: App) =>
  routes.reduce((sum, { isOn, stuck }) => sum + (isOn ? stuck : 0), 0);

/** When or how often each of these is tried, or nothing when that is not the same for all of them. */
function sharedPace(failing: Route[], timeZone: string | null) {
  const [pace, ...others] = new Set(
    failing.map((route) => tryAgain(route, timeZone)),
  );
  return others.length === 0 ? pace : undefined;
}

export function tryAgain(
  { secondsBetweenChecks, waitsUntil }: Route,
  timeZone: string | null,
) {
  if (waitsUntil)
    return `The app asked us to wait. We try again at ${when(waitsUntil, timeZone)}.`;
  if (secondsBetweenChecks === null) return undefined;
  const minutes = secondsBetweenChecks / 60;
  return `We try again every ${minutes === 1 ? "minute" : count(minutes, "minute")}.`;
}

export const areSaved = (events: number) =>
  `${count(events, "event")} ${events === 1 ? "is" : "are"} saved. Press Send all when the app is fixed.`;
