import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { SendResult } from "./send-result";

const batch = {
  id: "01a2ae70-8435-74bf-aab1-73a86b761413",
  sample: "payment_succeeded" as const,
  sender: { name: "Stripe" },
  askedFor: 100,
  accepted: 100,
  refused: 0,
  saved: 100,
  sentAt: new Date(),
  tookMs: 6_200,
  unfinished: null,
};

test.each([
  [
    batch,
    "Sent 100 events in 6.2 seconds. 100 accepted, 0 refused.",
    "See these 100 events",
  ],
  [
    { ...batch, accepted: 80, refused: 20, saved: 80 },
    "Sent 100 events in 6.2 seconds. 80 accepted, 20 refused.",
    "See these 80 events",
  ],
  // Saved, and its answer never came.
  [
    { ...batch, askedFor: 10, accepted: 9, refused: 1, saved: 10 },
    "Sent 10 events in 6.2 seconds. 9 accepted, 1 refused.",
    "See these 10 events",
  ],
  [
    { ...batch, accepted: 0, refused: 100, saved: 0 },
    "Sent 100 events in 6.2 seconds. 0 accepted, 100 refused.",
    null,
  ],
])("the result of a send is told in one line", (sent, line, link) => {
  const html = renderToStaticMarkup(
    createElement(SendResult, {
      batch: sent,
      name: "Payment succeeded",
      timeZone: "Asia/Kolkata",
    }),
  );
  const text = html.replace(/<[^>]+>/g, "");
  expect(text).toContain(line);
  if (link) expect(text).toContain(link);
  else expect(text).not.toContain("See ");
});
