import { expect, test } from "vitest";
import {
  isTicked,
  numberThat,
  numberTicked,
  setTick,
  type Ticks,
} from "./ticks";

type Row = { id: string; goes: boolean };
const [a, b, c, d]: [Row, Row, Row, Row] = [
  { id: "a", goes: true },
  { id: "b", goes: false },
  { id: "c", goes: true },
  { id: "d", goes: true },
];
const goes = (row: Row) => row.goes;

test("each ticked event counts, also when newer events push it off the screen", () => {
  let ticks: Ticks<Row> = { isAll: false, rows: [] };
  for (const row of [a, b, c]) ticks = setTick(ticks, row, true);
  ticks = setTick(ticks, b, true);
  expect(numberTicked(ticks, 118)).toBe(3);
  expect(numberThat(ticks, goes, 100)).toBe(2);
  expect([a, b, c, d].map(({ id }) => isTicked(ticks, id))).toEqual([
    true,
    true,
    true,
    false,
  ]);
  ticks = setTick(ticks, a, false);
  expect(numberTicked(ticks, 118)).toBe(2);
  expect(numberThat(ticks, goes, 100)).toBe(1);
});

test("after Select all every event that matches is ticked but the ones that are unticked again", () => {
  let ticks: Ticks<Row> = { isAll: true, rows: [] };
  expect(numberTicked(ticks, 118)).toBe(118);
  expect(numberThat(ticks, goes, 100)).toBe(100);
  ticks = setTick(setTick(ticks, a, false), b, false);
  expect(numberTicked(ticks, 118)).toBe(116);
  expect(numberThat(ticks, goes, 100)).toBe(99);
  expect([a, b, c].map(({ id }) => isTicked(ticks, id))).toEqual([
    false,
    false,
    true,
  ]);
  ticks = setTick(ticks, a, true);
  expect(numberTicked(ticks, 118)).toBe(117);
});
