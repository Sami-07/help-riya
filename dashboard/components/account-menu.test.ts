import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, test, vi } from "vitest";
import { AccountMenu } from "./account-menu";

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

/** What stands in the open menu, line by line. */
function opened() {
  const html = renderToStaticMarkup(
    createElement(AccountMenu, { email: "riya@shop.in" }),
  );
  const [, menu = ""] = html.split("<section");
  const [label = "", item = ""] = menu.split(/(?=<[^>]*role="menuitem")/);
  const textOf = (part: string) => part.replace(/^[^<]*>|<[^>]+>/g, "");
  return {
    label: textOf(label),
    item: textOf(item),
    canBePressed: !item.includes('aria-disabled="true"'),
  };
}
const READY = { label: "riya@shop.in", item: "Sign out", canBePressed: true };
const WORKING = { ...READY, item: "Signing out", canBePressed: false };

test("the menu shows the email and signs out to the sign-in page, and stays open meanwhile", () => {
  signOut.mockReturnValue(new Promise(() => {}));
  expect(opened()).toEqual(READY);
  expect(page.item.closeOnClick).toBe(false);
  expect(signOut).not.toHaveBeenCalled();
  page.item.onClick?.();
  expect(signOut.mock.calls).toEqual([[{ redirectUrl: "/sign-in" }]]);
  expect(opened()).toEqual(WORKING);
});

test("a sign-out that failed can be tried again", async () => {
  signOut.mockRejectedValue(new Error("No connection"));
  opened();
  page.item.onClick?.();
  expect(opened()).toEqual(WORKING);
  await vi.waitFor(() => {
    expect(opened()).toEqual(READY);
  });
  page.item.onClick?.();
  expect(signOut).toHaveBeenCalledTimes(2);
});
