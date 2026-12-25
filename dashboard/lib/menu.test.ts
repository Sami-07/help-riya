import { expect, test } from "vitest";
import { onPage } from "./menu";

test("an open menu stays open on its page, closes on the next one, and is closed when she comes back", () => {
  const opened = { page: "/events", isOpen: true };
  expect(onPage(opened, "/events").isOpen).toBe(true);
  const onApp = onPage(opened, "/apps/1");
  expect(onApp.isOpen).toBe(false);
  expect(onPage(onApp, "/events").isOpen).toBe(false);
});
