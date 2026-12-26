import type { DeliveryState } from "database/client";
import { stateWords } from "@/components/state-word";

/**
 * The events the owner ticked in the list, as they were then. A tick stays when newer events push its event off the
 * screen. After "Select all" these are the ones she unticked again.
 */
export type Ticks<Row extends { id: string }> = { isAll: boolean; rows: Row[] };

export const isTicked = <Row extends { id: string }>(
  { isAll, rows }: Ticks<Row>,
  id: string,
) => rows.some((row) => row.id === id) !== isAll;

export const setTick = <Row extends { id: string }>(
  { isAll, rows }: Ticks<Row>,
  row: Row,
  isOn: boolean,
): Ticks<Row> => {
  const others = rows.filter(({ id }) => id !== row.id);
  return { isAll, rows: isOn === isAll ? others : [...others, row] };
};

type Delivery = {
  appId: string;
  state: DeliveryState;
  isRouteOn: boolean;
};

/** What is ticked, as `countTicked` in `database/resend.ts` counts it after "Select all". */
export type Counted = {
  ticked: number;
  toAnyApp: number;
  deliveries: (Delivery & { sender: string; count: number })[];
};

const canGo = ({ state, isRouteOn }: Delivery) =>
  state !== "waiting" && isRouteOn;

/** The same for events that are ticked one by one. `state` is the filter of the list. */
export function countRows(
  rows: { sender: string; deliveries: Partial<Record<string, Delivery>> }[],
  state: DeliveryState | undefined,
): Counted {
  const perRow = rows.map(({ sender, deliveries }) =>
    Object.values(deliveries).flatMap((delivery) =>
      delivery && (!state || delivery.state === state)
        ? [{ ...delivery, sender, count: 1 }]
        : [],
    ),
  );
  return {
    ticked: rows.length,
    toAnyApp: perRow.filter((deliveries) => deliveries.some(canGo)).length,
    deliveries: perRow.flat(),
  };
}

/** Where "Re-send" goes until she chooses: to the app that the list is filtered by, or to that of the outage it shows. */
export const firstTarget = (
  filters: { appId?: string | undefined },
  outageAppId: string | undefined,
  apps: { id: string }[],
) => filters.appId ?? outageAppId ?? apps[0]?.id ?? "";

/**
 * One event to one app goes out at once, unless its button always asks. With more ticked, the question tells about the
 * ones that are left out.
 */
export const goesWithoutQuestion = (
  ticked: number,
  apps: { count: number }[],
  alwaysAsks = false,
) => !alwaysAsks && ticked === 1 && apps.length === 1 && apps[0]?.count === 1;

const list = new Intl.ListFormat("en-GB");

/** How many of the ticked events a re-send takes, to one app or without it to every app, and when none, why. */
export function resendTo(
  { ticked, toAnyApp, deliveries }: Counted,
  apps: { id: string; name: string }[],
  appId: string | undefined,
  state: DeliveryState | undefined,
) {
  const there = deliveries.filter((one) => !appId || one.appId === appId);
  const number = appId
    ? there.filter(canGo).reduce((sum, one) => sum + one.count, 0)
    : toAnyApp;
  if (number > 0) return { number, whyNone: null };
  const nameOf = (id: string) => apps.find((app) => app.id === id)?.name ?? "";
  const turnedOff = there
    .filter((one) => one.state !== "waiting")
    .map((one) => `${one.sender} → ${nameOf(one.appId)}`);
  const [they, are, go] =
    ticked === 1 ? ["It", "is", "does"] : ["They", "are", "do"];
  const target = appId ? nameOf(appId) : "any app";
  return {
    number,
    whyNone:
      turnedOff.length > 0
        ? `Can't re-send. You turned off ${list.format(new Set(turnedOff))}.`
        : there.length > 0
          ? `Can't re-send. ${they} ${are} still on the way.`
          : state
            ? `Can't re-send. ${they} ${are} not ${stateWords[state]} for ${target}.`
            : `Can't re-send. ${they} ${go} not go to ${target}.`,
  };
}
