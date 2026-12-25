import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { countRows, resendTo } from "@/lib/ticks";
import { ResendTicked } from "./resend-ticked";

// They need a signed-in owner. Nothing is pressed here.
vi.mock("@/lib/actions", () => ({}));

const apps = [{ id: "orders", name: "Orders app" }];
const shown = (isRouteOn: boolean) => {
  const rows = [
    {
      sender: "Stripe",
      deliveries: {
        orders: { appId: "orders", state: "not_sent" as const, isRouteOn },
      },
    },
  ];
  return renderToStaticMarkup(
    createElement(ResendTicked, {
      resend: resendTo(countRows(rows, undefined), apps, "orders", undefined),
      ticked: 1,
      selection: { filters: {} },
    }),
  ).replace(/<[^>]+>/g, "");
};

test("the page shows the button, or in its place why the ticked event cannot be re-sent", () => {
  expect(shown(true)).toBe("Re-send 1");
  expect(shown(false)).toBe(
    "Can&#x27;t re-send. You turned off Stripe → Orders app.",
  );
});
