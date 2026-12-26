import { expect, test } from "vitest";
import { opensRow } from "./opens-row";

const plain = {
  isOnControl: false,
  hasMarkedText: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
};

test("a plain click anywhere on a row opens it", () => {
  expect(opensRow(plain)).toBe(true);
});

test.each([
  ["on its link or checkbox", { isOnControl: true }],
  ["that ends the marking of text", { hasMarkedText: true }],
  ["with Ctrl held", { ctrlKey: true }],
  ["with Cmd held", { metaKey: true }],
  ["with Shift held", { shiftKey: true }],
])("a click %s does not open the row", (_, click) => {
  expect(opensRow({ ...plain, ...click })).toBe(false);
});
