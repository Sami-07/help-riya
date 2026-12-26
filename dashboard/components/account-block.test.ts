import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, test, vi } from "vitest";
import { AccountBlock } from "./account-block";

type ButtonProps = ComponentProps<
  typeof import("./working-button").WorkingButton
>;

const page = vi.hoisted((): { isWorking: boolean; press: () => void } => ({
  isWorking: false,
  press: () => {},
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
// Only a browser can press the button. The button itself is real.
vi.mock("./working-button", async (importActual) => {
  const actual = await importActual<typeof import("./working-button")>();
  return {
    WorkingButton: (props: ButtonProps & { onClick: () => void }) => {
      page.press = props.onClick;
      return createElement(actual.WorkingButton, props);
    },
  };
});

beforeEach(() => {
  page.isWorking = false;
  signOut.mockReset();
});

const EMAIL = "riya.with.a.very.long.name@orders.of.a.shop.example.in";

/** What stands in the block before anything is pressed. */
function shown() {
  const html = renderToStaticMarkup(
    createElement(AccountBlock, { email: EMAIL }),
  );
  const [, title, email] =
    /<p[^>]* title="([^"]*)"[^>]*>(.*?)<\/p>/.exec(html) ?? [];
  const [, attributes = "", inside = ""] =
    /<button([^>]*)>(.*?)<\/button>/s.exec(html) ?? [];
  return {
    title,
    email,
    button: inside.replace(/<[^>]+>/g, ""),
    canBePressed: !attributes.includes(' disabled=""'),
  };
}
const READY = {
  title: EMAIL,
  email: EMAIL,
  button: "Sign out",
  canBePressed: true,
};
const WORKING = { ...READY, button: "Signing out", canBePressed: false };

test("the email and the button are there without a press, and the button signs out to the sign-in page", () => {
  signOut.mockReturnValue(new Promise(() => {}));
  expect(shown()).toEqual(READY);
  expect(signOut).not.toHaveBeenCalled();
  page.press();
  expect(signOut.mock.calls).toEqual([[{ redirectUrl: "/sign-in" }]]);
  expect(shown()).toEqual(WORKING);
});

test("a sign-out that failed can be tried again", async () => {
  signOut.mockRejectedValue(new Error("No connection"));
  shown();
  page.press();
  expect(shown()).toEqual(WORKING);
  await vi.waitFor(() => {
    expect(shown()).toEqual(READY);
  });
  page.press();
  expect(signOut).toHaveBeenCalledTimes(2);
});
