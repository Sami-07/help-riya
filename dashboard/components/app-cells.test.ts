import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { AppCells, AppHeads, type Delivery } from "./app-cells";

const apps = ["Orders app", "Inventory app", "Email app", "Loyalty app"].map(
  (name) => ({ id: name, name }),
);
const deliveries: Record<string, Delivery> = {
  "Orders app": { state: "stuck", isSendingAgain: false },
  "Inventory app": { state: "not_sent", isSendingAgain: false },
  "Email app": { state: "waiting", isSendingAgain: true },
  "Loyalty app": { state: "delivered", isSendingAgain: false },
};

const others = { ...deliveries, "Inventory app": undefined };

/** The text of each cell, as a laptop shows it. */
function cellsOf(count: number, to: Partial<Record<string, Delivery>>) {
  const shown = apps.slice(0, count);
  const html = renderToStaticMarkup(
    createElement(
      Fragment,
      null,
      createElement(AppHeads, { apps: shown }),
      createElement(AppCells, { apps: shown, deliveries: to }),
    ),
  );
  return html
    .replace(/<span class="[^"]* md:hidden">[^<]*<\/span>/g, "")
    .split(/<\/t[hd]>/)
    .slice(0, -1)
    .map((cell) =>
      cell
        .replace(/<[^>]+>/g, " ")
        .trim()
        .split(/\s{2,}/),
    );
}

test("up to 3 apps have a column each", () => {
  expect(cellsOf(3, others)).toEqual([
    ["→ Orders app"],
    ["→ Inventory app"],
    ["→ Email app"],
    ["Stuck"],
    ["not sent here"],
    ["Sending again"],
  ]);
});

test("from 4 apps on, one column names each app that the event goes to with its state", () => {
  expect(cellsOf(4, deliveries)).toEqual([
    ["Apps"],
    [
      "Stuck",
      "→ Orders app",
      "Not sent",
      "→ Inventory app",
      "Sending again",
      "→ Email app",
      "Delivered",
      "→ Loyalty app",
    ],
  ]);
  expect(cellsOf(4, others).flat()).not.toContain("→ Inventory app");
  expect(cellsOf(4, {})).toEqual([["Apps"], ["not sent to any app"]]);
});
