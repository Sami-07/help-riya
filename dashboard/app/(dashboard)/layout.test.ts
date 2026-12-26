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

test("the page arrives with the account below the menu on a wide screen, and as an avatar beside the logo on a phone", async () => {
  const page = await DashboardLayout({ children: "The page" });
  const html = await new Response(
    await renderToReadableStream(createElement("div", null, page)),
  ).text();
  const menu = /<aside.*<\/aside>/s.exec(html)?.[0] ?? "";
  const [top = "", rest = ""] = menu.split(/(?=<nav)/);
  const [, below = ""] = rest.split("</nav>");
  const classesOf = (tag = "") =>
    /class="([^"]*)"/.exec(tag)?.[1]?.split(" ") ?? [];

  expect(top).toContain('aria-label="Catchup"');
  expect(top.match(/<button/g)).toHaveLength(1);
  const [avatar = "", avatarButton] =
    /(<button[^>]*aria-label="Account"[^>]*>).*<\/button>/s.exec(top) ?? [];
  expect(avatarButton).toContain('aria-haspopup="menu"');
  expect(classesOf(avatarButton)).toContain("md:hidden");
  expect(avatar.replace(/<[^>]+>/g, "")).toBe("R");

  // As high as what is visible: 100vh ends below a mobile browser's toolbar, and takes the account with it.
  expect(classesOf(menu)).toContain("md:h-dvh");
  expect(classesOf(below)).toEqual(
    expect.arrayContaining(["hidden", "md:flex"]),
  );
  expect(below).toContain('data-slot="avatar"');
  expect(below.match(/(?<=>)[^<]+/g)).toEqual(["R", "riya@shop.in"]);
  expect(below.match(/<button/g)).toHaveLength(1);
  const [icon] =
    /<button[^>]*aria-label="Sign out menu"[^>]*>/.exec(below) ?? [];
  expect(icon).toContain('aria-haspopup="menu"');
});
