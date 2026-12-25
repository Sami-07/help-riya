/** The events the owner ticked in the list. A tick stays when newer events push its event off the screen. */
export type Ticks = string[] | "all that match";

export const ticksOnScreen = (ticks: Ticks, shown: string[]) =>
  ticks === "all that match" ? shown : shown.filter((id) => ticks.includes(id));

export const numberTicked = (ticks: Ticks, total: number) =>
  ticks === "all that match" ? total : ticks.length;

/** Ticks or unticks these events. The first one unticked after "Select all" leaves the others on the screen ticked. */
export function setTicks(
  ticks: Ticks,
  shown: string[],
  ids: string[],
  isTicked: boolean,
): Ticks {
  const before = ticks === "all that match" ? shown : ticks;
  return isTicked
    ? [...new Set([...before, ...ids])]
    : before.filter((id) => !ids.includes(id));
}
