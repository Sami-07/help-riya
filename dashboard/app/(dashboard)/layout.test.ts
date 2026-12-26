import { createElement } from "react";
import { renderToReadableStream } from "react-dom/server";
import { beforeEach, expect, test, vi } from "vitest";
import DashboardLayout from "./layout";

type Named = { id: string; name: string };

const saved = vi.hoisted((): { senders: Named[]; apps: Named[] } => ({
  senders: [],
  apps: [],
}));

// Clerk signs in only with its own servers.
vi.mock("@/lib/account", () => ({
  getAccount: () =>
    Promise.resolve({ id: "1", email: "riya@shop.in", timeZone: null }),
  prisma: {},
  getSendersAndApps: () => Promise.resolve(saved),
}));
vi.mock("database/home", () => ({
  findStatusLine: () => Promise.resolve(null),
}));
vi.mock("@/lib/actions", () => ({}));
// A tooltip opens only in a browser. Its button is real.
vi.mock("@/components/ui/tooltip", async (importActual) => ({
  ...(await importActual<object>()),
  TooltipContent: "section",
}));
vi.mock("@clerk/nextjs", () => ({ useClerk: () => ({}) }));
// Next.js gives these only to a page that it serves itself.
vi.mock("next/navigation", async (importActual) => ({
  ...(await importActual<object>()),
  usePathname: () => "/",
  useRouter: () => ({}),
  useSearchParams: () => new URLSearchParams(),
}));

beforeEach(() => {
  saved.apps = [];
  saved.senders = [];
});

async function openPage() {
  const page = await DashboardLayout({ children: "The page" });
  return new Response(
    await renderToReadableStream(createElement("div", null, page)),
  ).text();
}

test("the page arrives with the account below the menu on a wide screen, and as an avatar beside the logo on a phone", async () => {
  const html = await openPage();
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

/** The heading's "+" and the links below it, in one section of the menu. */
function sectionOf(html: string, heading: string) {
  const menu = /<nav.*<\/nav>/s.exec(html)?.[0] ?? "";
  const section =
    menu.split(/(?=<h2)/).find((part) => part.includes(`>${heading}</h2>`)) ??
    "";
  const links = [...section.matchAll(/<a ([^>]*)>(.*?)<\/a>/gs)].map(
    ([, attributes = "", inside = ""]) => ({
      href: /href="([^"]*)"/.exec(attributes)?.[1],
      name: /aria-label="([^"]*)"/.exec(attributes)?.[1],
      classes: /class="([^"]*)"/.exec(attributes)?.[1]?.split(" "),
      texts: inside.match(/(?<=>|^)[^<]+/g) ?? [],
      hasIcon: inside.includes("<svg"),
    }),
  );
  return {
    plus: links.find(({ hasIcon }) => hasIcon),
    tooltip: /<section[^>]*>([^<]*)</.exec(section)?.[1],
    rows: links
      .filter(({ hasIcon }) => !hasIcon)
      .map(({ href, texts }) => [href, ...texts]),
  };
}

const SECTIONS = [
  {
    heading: "Apps",
    add: "Add app",
    href: "/apps/new",
    fill: () => {
      saved.apps = [{ id: "7", name: "Orders app" }];
    },
    rows: [["/apps/7", "Orders app"]],
  },
  {
    heading: "Senders",
    add: "Add sender",
    href: "/senders/new",
    fill: () => {
      saved.senders = [{ id: "8", name: "Stripe" }];
    },
    rows: [["/senders/8", "Stripe", "no event yet"]],
  },
];

test.each(SECTIONS)(
  '$heading has a "+" named "$add" beside its heading, and no row that says it again below the list',
  async ({ heading, add, href, fill, rows }) => {
    fill();
    const section = sectionOf(await openPage(), heading);
    expect(section.plus).toMatchObject({ href, name: add, texts: [] });
    expect(section.plus?.classes).toContain("max-md:size-10");
    expect(section.tooltip).toBe(add);
    expect(section.rows).toEqual(rows);
  },
);

test.each(SECTIONS)(
  'with nothing in $heading the row "$add" stands below the heading, and the "+" beside it',
  async ({ heading, add, href }) => {
    const section = sectionOf(await openPage(), heading);
    expect(section.plus).toMatchObject({ href, name: add, texts: [] });
    expect(section.tooltip).toBe(add);
    expect(section.rows).toEqual([[href, add]]);
  },
);
