import { expect, test } from "vitest";
import { whatToShow } from "./last-good";

const stuck = { good: "the stuck events", address: "/events?state=stuck" };

test("the first good read is shown, also after a first read that failed or was too slow", () => {
  expect(whatToShow({ good: "the events", words: "Too long." })).toEqual({
    good: "the events",
    isOfThisAddress: true,
  });
});

test("a read that fails leaves the last one of the same address, also when there are words for it", () => {
  expect(
    whatToShow({ last: stuck, address: stuck.address, words: "Too long." }),
  ).toEqual({ good: stuck.good, isOfThisAddress: true });
});

test("a read that fails after another filter was pressed leaves the old list, and tells that it is the old one", () => {
  expect(whatToShow({ last: stuck, address: "/events" })).toEqual({
    good: stuck.good,
    isOfThisAddress: false,
  });
});

test("a search that is too slow says so in place of the list of another address", () => {
  expect(
    whatToShow({
      last: stuck,
      address: "/events?search=a",
      words: "Too long.",
    }),
  ).toEqual({ words: "Too long." });
});

test("only a first read that fails without words for it is the error page", () => {
  expect(whatToShow({ address: "/events" })).toBeNull();
});
