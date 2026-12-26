import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, test, vi } from "vitest";
import { ActionForm } from "./action-form";
import { SenderKindAndName } from "./sender-kind-and-name";
import { NameField, UrlField } from "./text-field";

type Action = ComponentProps<typeof ActionForm>["action"];

const page = vi.hoisted(
  (): {
    result: unknown;
    send: (before: unknown, form: FormData) => Promise<unknown>;
  } => ({ result: undefined, send: () => Promise.resolve() }),
);

// Only a browser keeps what an action answered. Here the next writing of the page gets it from this.
vi.mock("react", async (importActual) => ({
  ...(await importActual<object>()),
  useActionState: (send: typeof page.send) => {
    page.send = send;
    return [page.result, () => {}, false];
  },
}));

beforeEach(() => {
  page.result = undefined;
});

const written = (action: Action) =>
  renderToStaticMarkup(
    // eslint-disable-next-line react/no-children-prop -- The types ask for them here.
    createElement(
      ActionForm,
      { action, button: "Save", workingText: "Saving", children: null },
      createElement(NameField, { defaultValue: "Orders app" }),
      createElement(UrlField),
    ),
  );

/** The form after it was sent and answered like this. */
async function answered(answer: Awaited<ReturnType<Action>>) {
  const action = () => Promise.resolve(answer);
  written(action);
  page.result = await page.send(page.result, new FormData());
  return written(action);
}

const TAKEN = "You already have an app named Orders app. Choose another name.";

test("a taken name is told once, right under the name field, and nothing says that it was saved", async () => {
  const html = await answered({ nameProblem: TAKEN });
  expect(html.split(TAKEN)).toHaveLength(2);
  const [name = "", rest = ""] = html.split(/(?=<label[^>]*for="url")/);
  expect(name).toMatch(
    /<input[^>]*aria-invalid="true"[^>]*aria-describedby="name-problem"/,
  );
  expect(name).toContain(`id="name-problem" role="alert"`);
  expect(name).toContain(TAKEN);
  expect(rest).not.toContain('aria-invalid="true"');
  expect(html).not.toContain("Saved");
  expect(await answered(undefined)).toContain("Saved");
});

test("any other problem is told above the button, and not at the name", async () => {
  const html = await answered("Type a URL.");
  const [, afterUrl = ""] = html.split(/<input[^>]*name="url"/);
  expect(afterUrl).toContain("Type a URL.");
  expect(html).not.toContain("name-problem");
  expect(html).not.toContain('aria-invalid="true"');
});

test("Add sender starts with a name that is free", () => {
  const nameWith = (...taken: string[]) =>
    /<input[^>]*name="name"[^>]*>/
      .exec(
        renderToStaticMarkup(createElement(SenderKindAndName, { taken })),
      )?.[0]
      .match(/ value="([^"]*)"/)?.[1];
  expect(nameWith()).toBe("Stripe");
  expect(nameWith("Shopify", "stripe ")).toBe("Stripe 2");
  expect(nameWith("Stripe", "STRIPE 2")).toBe("Stripe 3");
});
