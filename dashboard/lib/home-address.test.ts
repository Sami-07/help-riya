import { expect, test } from "vitest";
import { homeHref } from "./home-address";

test("the panel of an outage opens on Home, or on the page of its app", () => {
  expect(homeHref()).toBe("/");
  expect(homeHref({ outage: "o" })).toBe("/?outage=o");
  expect(homeHref({ app: "a" })).toBe("/apps/a");
  expect(homeHref({ app: "a", outage: "o", show: 100, event: "e" })).toBe(
    "/apps/a?outage=o&show=100&event=e",
  );
});
