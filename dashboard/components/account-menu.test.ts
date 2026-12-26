import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, test, vi } from "vitest";
import { AccountBlock, AccountMenu } from "./account-menu";

type Item = { closeOnClick?: boolean; onClick?: () => void };

const page = vi.hoisted((): { isWorking: boolean; item: Item } => ({
  isWorking: false,
  item: {},
}));
const signOut = vi.hoisted(() => vi.fn<(options: object) => Promise<void>>());

// Clerk signs out only with its own servers.
vi.mock("@clerk/nextjs", () => ({ useClerk: () => ({ signOut }) }));
// Only a browser keeps what a press sets. Here the next writing of the page gets it from this.
vi.mock("react", async (importActual) => ({
  ...(await importActual<object>()),
  useState: () => [
    page.isWorking,
    (isWorking: boolean) => {
      page.isWorking = isWorking;
    },
  ],
}));
// The menu opens only in a browser. What is inside it is real.
vi.mock("./ui/dropdown-menu", async (importActual) => {
  const actual = await importActual<typeof import("./ui/dropdown-menu")>();
  return {
    ...actual,
    DropdownMenuContent: "section",
    DropdownMenuItem: (props: Item) => {
      page.item = props;
      return createElement(actual.DropdownMenuItem, props);
    },
  };
});

beforeEach(() => {
  page.isWorking = false;
  signOut.mockReset();
});

const EMAIL = "riya.with.a.very.long.name@orders.of.a.shop.example.in";

const LAYOUTS = [
  {
    width: "phone",
    Account: AccountMenu,
    before: ["R"],
    inMenu: [EMAIL, "Sign out"],
  },
  {
    width: "wide screen",
    Account: AccountBlock,
    before: ["R", EMAIL],
    inMenu: ["Sign out"],
  },
];

/** What stands there before a press, and what the open menu adds. */
function opened(Account: typeof AccountMenu) {
  const html = renderToStaticMarkup(createElement(Account, { email: EMAIL }));
  const [before = "", menu = ""] = html.split("<section");
  const textsOf = (part: string) => part.match(/(?<=>)[^<]+/g) ?? [];
  return {
    before: textsOf(before),
    inMenu: textsOf(menu),
    title: / title="([^"]*)"[^>]*>[^<]*@/.exec(html)?.[1],
    canBePressed: !menu.includes('aria-disabled="true"'),
  };
}

test.each(LAYOUTS)(
  "on a $width the menu signs out to the sign-in page, and stays open meanwhile",
  ({ Account, before, inMenu }) => {
    signOut.mockReturnValue(new Promise(() => {}));
    expect(opened(Account)).toEqual({
      before,
      inMenu,
      title: EMAIL,
      canBePressed: true,
    });
    expect(page.item.closeOnClick).toBe(false);
    expect(signOut).not.toHaveBeenCalled();
    page.item.onClick?.();
    expect(signOut.mock.calls).toEqual([[{ redirectUrl: "/sign-in" }]]);
    expect(opened(Account)).toEqual({
      before,
      inMenu: [...inMenu.slice(0, -1), "Signing out"],
      title: EMAIL,
      canBePressed: false,
    });
  },
);

test.each(LAYOUTS)(
  "on a $width a sign-out that failed can be tried again",
  async ({ Account }) => {
    signOut.mockRejectedValue(new Error("No connection"));
    const ready = opened(Account);
    page.item.onClick?.();
    expect(opened(Account).canBePressed).toBe(false);
    await vi.waitFor(() => {
      expect(opened(Account)).toEqual(ready);
    });
    page.item.onClick?.();
    expect(signOut).toHaveBeenCalledTimes(2);
  },
);

test("a long email wraps in the phone's menu, where no title can be read, and stays on one line on a wide screen", () => {
  const classesOfEmail = (Account: typeof AccountMenu) => {
    const html = renderToStaticMarkup(createElement(Account, { email: EMAIL }));
    const [tag = ""] = /<[^>]*>(?=[^<]*@)/.exec(html) ?? [];
    return /class="([^"]*)"/.exec(tag)?.[1]?.split(" ") ?? [];
  };
  expect(classesOfEmail(AccountMenu)).toContain("wrap-anywhere");
  expect(classesOfEmail(AccountMenu)).not.toContain("truncate");
  expect(classesOfEmail(AccountBlock)).toContain("truncate");
});
