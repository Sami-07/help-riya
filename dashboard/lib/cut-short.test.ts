import { expect, test } from "vitest";
import { cutShort } from "./cut-short";

test.each([
  { what: "a short text", text: "a\nb", shown: "a\nb", isCutInLine: false },
  {
    what: "many lines",
    text: "a\n".repeat(100),
    shown: "a\n".repeat(23) + "a",
    isCutInLine: false,
  },
  {
    what: "one very long line",
    text: "a".repeat(100_000),
    shown: "a".repeat(2_000),
    isCutInLine: true,
  },
  {
    what: "24 ordinary lines, however many characters they are together",
    text: Array(24).fill("x".repeat(1_000)).join("\n"),
    shown: Array(24).fill("x".repeat(1_000)).join("\n"),
    isCutInLine: false,
  },
  {
    what: "a very long line among short ones",
    text: ["first", "a".repeat(100_000), "last"].join("\n"),
    shown: ["first", "a".repeat(2_000), "last"].join("\n"),
    isCutInLine: true,
  },
  {
    what: "an emoji where the cut falls",
    text: `${"a".repeat(1_999)}🎉🎉`,
    shown: "a".repeat(1_999),
    isCutInLine: true,
  },
])("a payload is cut short: $what", ({ text, shown, isCutInLine }) => {
  expect(cutShort(text)).toEqual({
    lines: text.split("\n").length,
    shown,
    isCutInLine,
  });
});
