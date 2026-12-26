import { createElement } from "react";
import { renderToReadableStream } from "react-dom/server";
import { expect, test, vi } from "vitest";
import AddSender from "./page";

// Clerk signs in only with its own servers.
vi.mock("@/lib/account", () => ({
  getAccount: () => Promise.resolve({ id: "1", timeZone: null }),
  getSendersAndApps: () =>
    Promise.resolve({ senders: [{ id: "1", name: "STRIPE" }], apps: [] }),
}));
vi.mock("@/lib/actions", () => ({ addSender: vi.fn() }));

test("Add sender starts with a name that none of the account's senders has", async () => {
  const page = await AddSender({});
  const html = await new Response(
    await renderToReadableStream(createElement("div", null, page)),
  ).text();
  expect(html).toMatch(/<input[^>]*name="name"[^>]* value="Stripe 2"/);
});
