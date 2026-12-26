import { createElement } from "react";
import { renderToReadableStream } from "react-dom/server";
import { expect, test, vi } from "vitest";
import DashboardLayout from "./layout";

// Clerk signs in only with its own servers.
vi.mock("@/lib/account", () => ({
  getAccount: () =>
    Promise.resolve({ id: "1", email: "riya@shop.in", timeZone: null }),
  prisma: {},
  getSendersAndApps: () => Promise.resolve({ senders: [], apps: [] }),
}));
vi.mock("database/home", () => ({
  findStatusLine: () => Promise.resolve(null),
}));
vi.mock("@/lib/actions", () => ({}));
vi.mock("@clerk/nextjs", () => ({ useClerk: () => ({}) }));
// Next.js gives these only to a page that it serves itself.
vi.mock("next/navigation", async (importActual) => ({
  ...(await importActual<object>()),
  usePathname: () => "/",
  useRouter: () => ({}),
  useSearchParams: () => new URLSearchParams(),
}));

test("the page arrives with the account's avatar, email and Sign out button below the menu, and only the logo above it", async () => {
  const page = await DashboardLayout({ children: "The page" });
  const html = await new Response(
    await renderToReadableStream(createElement("div", null, page)),
  ).text();
  const menu = /<aside.*<\/aside>/s.exec(html)?.[0] ?? "";
  const [top = "", rest = ""] = menu.split(/(?=<nav)/);
  const [, below = ""] = rest.split("</nav>");

  expect(top).toContain('aria-label="Catchup"');
  expect(top).not.toContain("<button");
  expect(top).not.toContain('data-slot="avatar"');
  expect(below).toContain('data-slot="avatar"');
  expect(below).not.toContain("aria-haspopup");
  expect(below.match(/<button/g)).toHaveLength(1);
  expect(below.match(/(?<=>)[^<]+/g)).toEqual([
    "R",
    "riya@shop.in",
    "Sign out",
  ]);
});
