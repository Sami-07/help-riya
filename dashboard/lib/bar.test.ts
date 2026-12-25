import { expect, test } from "vitest";
import { cutBar } from "./bar";

const MINUTE = 60_000;
const day = { from: new Date(0), to: new Date(24 * 60 * MINUTE) };
const at = (minute: number) => new Date(minute * MINUTE);
const stretch = (start: number, end: number | null) => ({
  startedAt: at(start),
  endedAt: end === null ? null : at(end),
});

/** The minutes of each piece, those of a stretch in brackets. */
const cut = (...parts: ReturnType<typeof stretch>[]) =>
  cutBar(parts, day).map(({ ms, part }) =>
    part ? [ms / MINUTE] : ms / MINUTE,
  );

test("a failure keeps its own piece when the owner's pause follows it at once", () => {
  expect(cut(stretch(600, 602), stretch(602, 630))).toEqual([
    600,
    [2],
    0,
    [28],
    810,
  ]);
});

test("a failure and a pause of the last minutes are two pieces, and the pause that is on goes up to now", () => {
  expect(cut(stretch(1434, 1439), stretch(1439, null))).toEqual([
    1434,
    [5],
    0,
    [1],
    0,
  ]);
});

test("failures close together have a piece of green between them, however short they are", () => {
  const six = [0, 1, 2, 3, 4, 5].map((n) =>
    stretch(100 + n * 12, 102 + n * 12),
  );
  const between = [10, [2]];
  expect(cut(...six)).toEqual([
    100,
    [2],
    ...[1, 2, 3, 4, 5].flatMap(() => between),
    1278,
  ]);
  expect(cut(stretch(100, 102), stretch(105, 107))).toEqual([
    100,
    [2],
    3,
    [2],
    1333,
  ]);
});

test("a stretch that began before the 24 hours is cut at their start, and a day with none is one piece", () => {
  expect(cut(stretch(-90, 30))).toEqual([0, [30], 1410]);
  expect(cut()).toEqual([1440]);
});
