import { expect, test } from "vitest";
import { cutBar } from "./bar";

const MINUTE = 60_000;
const day = { from: new Date(0), to: new Date(24 * 60 * MINUTE) };
const at = (minute: number) => new Date(minute * MINUTE);
const stretch = (start: number, end: number | null, kind = "failing") => ({
  kind,
  startedAt: at(start),
  endedAt: end === null ? null : at(end),
});

/** The minutes of each piece in each group, those of a stretch as text. */
const cut = (...parts: ReturnType<typeof stretch>[]) =>
  cutBar(parts, day).map((group) =>
    group.map(({ ms, part }) => (part ? String(ms / MINUTE) : ms / MINUTE)),
  );

test("no green lies between a failure and the owner's pause that follows it at once", () => {
  expect(cut(stretch(600, 602), stretch(602, 630, "paused"))).toEqual([
    [600],
    ["2", "28", 810],
  ]);
});

test("a failure and a pause of the last minutes are two pieces, and the pause that is on goes up to now", () => {
  expect(cut(stretch(1434, 1439), stretch(1439, null, "paused"))).toEqual([
    [1434],
    ["5", "1"],
  ]);
});

test("each of the failures close together is in one group with the green after it, however short they are", () => {
  const six = [0, 1, 2, 3, 4, 5].map((n) =>
    stretch(100 + n * 12, 102 + n * 12),
  );
  expect(cut(...six)).toEqual([
    [100],
    ...[1, 2, 3, 4, 5].map(() => ["2", 10]),
    ["2", 1278],
  ]);
  expect(cut(stretch(100, 102), stretch(105, 107))).toEqual([
    [100],
    ["2", 3],
    ["2", 1333],
  ]);
});

test("a stretch that began before the 24 hours is cut at their start, and a day with none is one piece", () => {
  expect(cut(stretch(-90, 30))).toEqual([["30", 1410]]);
  expect(cut()).toEqual([[1440]]);
});
