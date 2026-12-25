import { expect, test } from "vitest";
import { numberTicked, setTicks, ticksOnScreen, type Ticks } from "./ticks";

test("an event stays ticked when newer events push it off the screen", () => {
  let ticks: Ticks = setTicks([], ["c", "b", "a"], ["c", "b", "a"], true);
  const afterTwoMore = ["e", "d", "c"];
  expect(numberTicked(ticks, 5)).toBe(3);
  expect(ticksOnScreen(ticks, afterTwoMore)).toEqual(["c"]);

  ticks = setTicks(ticks, afterTwoMore, ["e"], true);
  expect(ticks).toEqual(["c", "b", "a", "e"]);
  ticks = setTicks(ticks, afterTwoMore, ["c"], false);
  expect(ticks).toEqual(["b", "a", "e"]);
  // "Select every event shown" off and on again.
  ticks = setTicks(ticks, afterTwoMore, afterTwoMore, false);
  expect(ticks).toEqual(["b", "a"]);
  ticks = setTicks(ticks, afterTwoMore, afterTwoMore, true);
  expect(ticks).toEqual(["b", "a", "e", "d", "c"]);
});

test("every event that matches counts as ticked until one on the screen is unticked", () => {
  const shown = ["c", "b"];
  expect(numberTicked("all that match", 118)).toBe(118);
  expect(ticksOnScreen("all that match", shown)).toEqual(shown);
  expect(setTicks("all that match", shown, ["c"], false)).toEqual(["b"]);
});
