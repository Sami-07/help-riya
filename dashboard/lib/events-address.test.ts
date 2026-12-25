import { expect, test } from "vitest";
import { eventsHref, filtersOf, readEventsAddress } from "./events-address";

test("the link from an outage opens the Events page with only its events to that app", () => {
  const [outage, app] = [
    "01a2ad76-8ae2-7662-b9b4-4dbb91aacade",
    "01a2ad76-8ae2-7662-b9b4-4dbb91aacadf",
  ];
  const { searchParams } = new URL(
    eventsHref({ outage, app }),
    "http://localhost",
  );
  expect(
    filtersOf(readEventsAddress(Object.fromEntries(searchParams))),
  ).toEqual({ outageId: outage, appId: app });
});
