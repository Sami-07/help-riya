import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { HomeRows } from "./home-rows";

// They need a signed-in owner. Nothing is pressed here.
vi.mock("@/lib/actions", () => ({ resumeApp: () => {}, tryAppNow: () => {} }));

type NeedsYou = ComponentProps<typeof HomeRows>["home"]["needsYou"][number];

const orders = {
  app: { id: "orders", name: "Orders app" },
  title: "Orders app",
  facts: [],
  waiting: 2,
};

const buttonOf = (row: NeedsYou) =>
  /<button[^>]*>(.*?)<\/button>/.exec(
    renderToStaticMarkup(
      createElement(HomeRows, {
        home: {
          sentence: "1 thing needs you.",
          under: "",
          needsYou: [row],
          happeningNow: [],
          handled: [],
        },
        timeZone: "UTC",
        hasGithubSender: false,
      }),
    ),
  )?.[1];

test("the button of an app that we stopped trying says Send all, and that of an app its owner paused says Resume", () => {
  const stopped = { kind: "stopped", code: null, outageId: "outage" } as const;
  expect(buttonOf({ ...orders, ...stopped })).toBe("Send all");
  expect(buttonOf({ ...orders, kind: "paused" })).toBe("Resume and send all 2");
  expect(buttonOf({ ...orders, kind: "paused", waiting: 0 })).toBe("Resume");
});
