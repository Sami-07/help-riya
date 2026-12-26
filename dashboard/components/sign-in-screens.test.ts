import { createRequire } from "node:module";
import { ClerkAPIResponseError } from "@clerk/nextjs/errors";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import SignInPage from "@/app/sign-in/[[...sign-in]]/page";
import SignUpPage from "@/app/sign-up/[[...sign-up]]/page";
import {
  pathAfter,
  sendOn,
  START,
  type FormState,
  type SignIn,
  type SignUp,
} from "@/lib/sign-in-flows";
import { AuthForm } from "./auth-form";
import { EmailedCodeForm } from "./emailed-code-form";
import { ForgotPasswordScreen } from "./forgot-password-form";
import { SignInScreen } from "./sign-in-form";
import { SignUpScreen } from "./sign-up-form";

const SITE = "https://trycatchup.example";
const EMAIL = "priya@example.com";
const PASSWORD = "the right one";
const CODE = "123456";

// Clerk's own code, which its script in the browser uses to read the page asked for and to refuse other sites.
const fromClerk = createRequire(
  createRequire(import.meta.url).resolve("@clerk/nextjs"),
);
const { RedirectUrls } = fromClerk(
  "@clerk/shared/internal/clerk-js/redirectUrls",
) as {
  RedirectUrls: new (
    options: object,
    props: object,
    search?: URLSearchParams,
  ) => Record<"getAfterSignInUrl" | "getAfterSignUpUrl", () => string>;
};
const redirects = (search?: URLSearchParams) =>
  new RedirectUrls(
    { allowedRedirectOrigins: [SITE, "https://*.trycatchup.example"] },
    {},
    search,
  );
const clerk = {
  status: "ready",
  buildAfterSignInUrl: ({ params }: { params?: URLSearchParams } = {}) =>
    redirects(params).getAfterSignInUrl(),
  buildAfterSignUpUrl: ({ params }: { params?: URLSearchParams } = {}) =>
    redirects(params).getAfterSignUpUrl(),
};

const hooks = vi.hoisted(() => ({
  useAuth: vi.fn(),
  useClerk: vi.fn(),
  useSignIn: vi.fn(),
  useSignUp: vi.fn(),
}));
vi.mock("@clerk/nextjs", () => hooks);

const push = vi.fn<(path: string) => void>();
const page = { origin: SITE, href: `${SITE}/sign-in` };

beforeEach(() => {
  vi.stubGlobal("window", { location: page });
  hooks.useAuth.mockReturnValue({ isLoaded: true, isSignedIn: false });
  hooks.useClerk.mockReturnValue(clerk);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.resetAllMocks();
  page.href = `${SITE}/sign-in`;
});

const OK = { error: null };
/** What Clerk's API answers when it refuses. */
const refused = (code: string, field?: string, meta: object = {}) => ({
  error: new ClerkAPIResponseError(code, {
    status: 422,
    data: [
      {
        code,
        message: `Clerk says ${code}`,
        meta: { param_name: field, ...meta },
      },
    ],
  }),
});

const started = (task?: { key: string }): SignIn["finalize"] =>
  vi.fn<SignIn["finalize"]>(({ navigate }) => {
    navigate({ session: { currentTask: task }, decorateUrl: (url) => url });
    return Promise.resolve(OK);
  });

function playSignIn(change: Partial<SignIn> = {}) {
  const signIn: SignIn = {
    status: "needs_identifier",
    password: vi.fn(({ emailAddress, password }) => {
      if (emailAddress !== EMAIL)
        return Promise.resolve(
          refused("form_identifier_not_found", "identifier"),
        );
      if (password !== PASSWORD)
        return Promise.resolve(refused("form_password_incorrect", "password"));
      signIn.status = "complete";
      return Promise.resolve(OK);
    }),
    create: vi.fn(({ identifier }) => {
      if (identifier !== EMAIL)
        return Promise.resolve(
          refused("form_identifier_not_found", "identifier"),
        );
      signIn.status = "needs_first_factor";
      return Promise.resolve(OK);
    }),
    resetPasswordEmailCode: {
      sendCode: vi.fn(() => Promise.resolve(OK)),
      verifyCode: vi.fn(({ code }) => {
        if (code !== CODE)
          return Promise.resolve(refused("form_code_incorrect", "code"));
        signIn.status = "needs_new_password";
        return Promise.resolve(OK);
      }),
      submitPassword: vi.fn(() => {
        signIn.status = "complete";
        return Promise.resolve(OK);
      }),
    },
    finalize: started(),
    ...change,
  };
  return signIn;
}

function playSignUp(change: Partial<SignUp> = {}) {
  const signUp: SignUp = {
    status: "missing_requirements",
    unverifiedFields: [],
    missingFields: ["email_address", "password"],
    password: vi.fn(({ emailAddress }) => {
      if (emailAddress === "taken@example.com")
        return Promise.resolve(
          refused("form_identifier_exists", "email_address"),
        );
      signUp.unverifiedFields = ["email_address"];
      signUp.missingFields = [];
      return Promise.resolve(OK);
    }),
    verifications: {
      sendEmailCode: vi.fn(() => Promise.resolve(OK)),
      verifyEmailCode: vi.fn(({ code }) => {
        if (code !== CODE)
          return Promise.resolve(refused("form_code_incorrect", "code"));
        signUp.status = "complete";
        return Promise.resolve(OK);
      }),
    },
    finalize: started(),
    ...change,
  };
  return signUp;
}

/** The first part of this kind on the screen that is not hidden. */
function find<Props>(
  node: ReactNode,
  kind: (props: Props) => ReactNode,
): Props | undefined {
  if (Array.isArray(node)) {
    for (const one of node as ReactNode[]) {
      const found = find(one, kind);
      if (found) return found;
    }
    return undefined;
  }
  if (isValidElement<Props>(node) && node.type === kind) return node.props;
  if (
    !isValidElement<{ hidden?: boolean; children?: ReactNode }>(node) ||
    node.props.hidden
  )
    return undefined;
  return find(node.props.children, kind);
}

function there<Part>(part: Part | undefined) {
  if (!part) throw new Error("It is not on the screen.");
  return part;
}

/** Uses a screen as a person does, and reads it as it stands. */
function visit<Attempt>(
  Screen: (
    props: {
      state: FormState;
      show: (change: Partial<FormState>) => void;
      enter: { path: () => string; push: (path: string) => void };
      isLoaded: boolean;
      redirectUrl?: string;
    } & Attempt,
  ) => ReactNode,
  attempt: Attempt,
  redirectUrl?: string,
) {
  let state = START;
  const after = Screen === (SignUpScreen as unknown) ? "sign-up" : "sign-in";
  const screen = () =>
    Screen({
      state,
      show: (change) => {
        state = { ...state, ...change };
      },
      enter: { path: () => pathAfter(clerk, after, redirectUrl), push },
      isLoaded: true,
      redirectUrl,
      ...attempt,
    });
  const codeForm = () => there(find(screen(), EmailedCodeForm));
  const html = () =>
    renderToStaticMarkup(screen()).replace(
      /<div hidden="">.*?<\/form><\/div>/s,
      "",
    );
  return {
    html,
    text: () => html().replace(/<[^>]+>/g, " "),
    /** The words of each button that can be pressed. */
    pressable: () =>
      [...html().matchAll(/<button(?![^>]* disabled="")[^>]*>(.*?)<\/button>/g)]
        .map(([, inside]) => inside?.replace(/<[^>]+>/g, ""))
        .sort(),
    fill: (values: Record<string, string>) =>
      there(find(screen(), AuthForm)).onSubmit((name) => values[name] ?? ""),
    enterCode: (code: string) => codeForm().onCode(code),
    askNewCode: () => codeForm().onNewCode(),
    useOtherEmail: () => {
      codeForm().onOtherEmail();
    },
  };
}

const right = { identifier: EMAIL, password: PASSWORD };
const details = { email_address: EMAIL, password: PASSWORD };

/** The page at an address, as it first opens. */
async function open(
  Page: typeof SignInPage | typeof SignUpPage,
  path?: string[],
  search: Record<string, string> = {},
) {
  hooks.useSignIn.mockReturnValue({ signIn: playSignIn() });
  hooks.useSignUp.mockReturnValue({ signUp: playSignUp() });
  const shown = await Page({
    params: Promise.resolve({ "sign-in": path, "sign-up": path }),
    searchParams: Promise.resolve(search),
  });
  const router = {
    push,
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
  };
  return renderToStaticMarkup(
    createElement(
      AppRouterContext,
      // Only `push` is used here, and Next.js adds to this list as it grows.
      { value: router as never },
      shown,
    ),
  );
}

const autofill = (html: string) =>
  [...html.matchAll(/autoComplete="([^"]*)"/gi)].map(([, value]) => value);

test("each page opens with its fields, filled in by a password manager, and leads to the other", async () => {
  const search = { redirect_url: `${SITE}/events` };
  const kept = `?redirect_url=${encodeURIComponent(search.redirect_url)}`;
  const signIn = await open(SignInPage, undefined, search);
  expect(autofill(signIn)).toEqual(["email", "current-password"]);
  expect(signIn).toContain(`href="/sign-up${kept}"`);
  expect(signIn).toContain(`href="/sign-in/forgot-password${kept}"`);
  const signUp = await open(SignUpPage, undefined, search);
  expect(autofill(signUp)).toEqual(["email", "new-password"]);
  expect(signUp).toContain(`href="/sign-in${kept}"`);
  // Clerk's older check for bots needs this place before the first call.
  expect(signUp).toContain('<div id="clerk-captcha"></div>');
  const forgot = await open(SignInPage, ["forgot-password"], search);
  expect(autofill(forgot)).toEqual(["email"]);
  expect(forgot).toContain(`href="/sign-in${kept}"`);
  await expect(open(SignInPage, ["factor-one"])).rejects.toThrow("404");
  await expect(open(SignUpPage, ["continue"])).rejects.toThrow("404");
});

test.each([
  [{ redirect_url: `${SITE}/events?search=evt_1` }, "/events?search=evt_1"],
  [{ redirect_url: "https://evil.example/" }, "/"],
  [{}, "/"],
])(
  "someone already signed in is sent on from each page: %o",
  async (search, path) => {
    hooks.useAuth.mockReturnValue({ isLoaded: true, isSignedIn: true });
    for (const [Page, at] of [
      [SignInPage, undefined],
      [SignInPage, ["forgot-password"]],
      [SignUpPage, undefined],
    ] as const) {
      const html = await open(Page, at && [...at], search);
      expect(html).toContain("You are signed in");
      expect(html).toMatch(
        new RegExp(
          `<a href="${path.replace("?", "\\?")}"[^>]*>Open Catchup</a>`,
        ),
      );
      expect(html).not.toContain("<form");
      expect(html).not.toContain("Loading");
    }
  },
);

test("whoever comes straight back to a sign-in page is not sent on again and again", () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 100_000 });
  const saved = new Map<string, string>();
  vi.stubGlobal("window", {
    location: page,
    sessionStorage: {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => saved.set(key, value),
    },
  });
  const replace = vi.fn<(path: string) => void>();
  sendOn("/events", replace);
  expect(replace.mock.calls).toEqual([["/events"]]);
  // The server could not see the login and sent them back, with or without a full page load.
  vi.setSystemTime(103_000);
  sendOn("/events", replace);
  expect(replace).toHaveBeenCalledOnce();
  vi.setSystemTime(160_000);
  sendOn("/", replace);
  expect(replace).toHaveBeenLastCalledWith("/");
  expect(page.href).toBe(`${SITE}/sign-in`);
});

test("nothing can be sent before Clerk is loaded, and it is said when it cannot be", async () => {
  hooks.useAuth.mockReturnValue({ isLoaded: false, isSignedIn: undefined });
  expect(await open(SignInPage)).toMatch(/<button[^>]* disabled=""/);
  hooks.useClerk.mockReturnValue({ ...clerk, status: "error" });
  for (const Page of [SignInPage, SignUpPage]) {
    const html = await open(Page);
    expect(html).toContain("could not be loaded");
    expect(html).not.toContain("<form");
  }
});

test.each([
  [undefined, "/"],
  [`${SITE}/events?search=evt_1#top`, "/events?search=evt_1#top"],
  ["/messages", "/messages"],
  ["https://evil.example/events", "/"],
  // Clerk lets every address under our own domain through.
  ["https://hooks.trycatchup.example/", "/"],
  [`${SITE}//evil.example`, "/"],
  ["javascript:alert(1)", "/"],
])("asked for %s, signing in goes to %s", async (redirectUrl, path) => {
  const signIn = playSignIn();
  const screen = visit(SignInScreen, { signIn }, redirectUrl);
  await screen.fill(right);
  expect(signIn.password).toHaveBeenCalledWith({
    emailAddress: EMAIL,
    password: PASSWORD,
  });
  expect(push.mock.calls).toEqual([[path]]);
  // It stays busy until the next page is there.
  expect(screen.pressable()).toEqual([]);
});

test("an address that Clerk sends Safari through is opened as a full page", async () => {
  const touch = "https://clerk.trycatchup.example/v1/client/touch";
  const finalize: SignIn["finalize"] = ({ navigate }) => {
    navigate({
      session: {},
      decorateUrl: (url) => `${touch}?redirect_url=${url}`,
    });
    return Promise.resolve(OK);
  };
  await visit(SignInScreen, { signIn: playSignIn({ finalize }) }).fill(right);
  expect(page.href).toBe(`${touch}?redirect_url=/`);
  expect(push).not.toHaveBeenCalled();
});

test("a wrong email or password is told at its field, and the next try can be sent", async () => {
  const screen = visit(SignInScreen, { signIn: playSignIn() });
  await screen.fill({ ...right, password: "a wrong one" });
  expect(screen.html()).toMatch(
    /<input(?=[^>]* name="password")(?=[^>]* aria-invalid="true")(?=[^>]* aria-describedby="password-problem")/,
  );
  expect(screen.html()).toMatch(
    /id="password-problem"[^>]*>This password is not right\./,
  );
  expect(screen.pressable()).toEqual(["Sign in"]);
  await screen.fill({ ...right, identifier: "nobody@example.com" });
  expect(screen.html()).toMatch(
    /id="identifier-problem"[^>]*>No account uses this email\./,
  );
  expect(screen.html()).not.toContain('id="password-problem"');
  await screen.fill(right);
  expect(push).toHaveBeenCalledWith("/");
});

test("while a call runs, its button says so and none can be pressed", async () => {
  let answer: (value: typeof OK) => void = () => undefined;
  const slow = () =>
    new Promise<typeof OK>((resolve) => {
      answer = resolve;
    });
  const signIn = visit(SignInScreen, {
    signIn: playSignIn({ password: slow }),
  });
  expect(signIn.pressable()).toEqual(["Sign in"]);
  const signingIn = signIn.fill(right);
  expect(signIn.text()).toContain("Signing in");
  expect(signIn.pressable()).toEqual([]);
  answer(OK);
  await signingIn;

  const played = playSignUp();
  const signUp = visit(SignUpScreen, { signUp: played });
  await signUp.fill(details);
  played.verifications.verifyEmailCode = slow;
  const checking = signUp.enterCode(CODE);
  expect(signUp.text()).toContain("Checking");
  expect(signUp.pressable()).toEqual([]);
  answer(OK);
  await checking;
});

test.each([
  ["needs_second_factor", "second step"],
  ["needs_client_trust", "second step"],
  ["needs_protect_check", "safety check"],
  ["needs_new_password", "new password"],
  ["needs_first_factor", "could not be finished"],
] as const)("a sign-in that ends as %s says so", async (status, words) => {
  const signIn = playSignIn({
    password: () => {
      signIn.status = status;
      return Promise.resolve(OK);
    },
  });
  const screen = visit(SignInScreen, { signIn });
  await screen.fill(right);
  expect(screen.html()).toMatch(new RegExp(`role="alert"[^>]*>[^<]*${words}`));
  expect(screen.pressable()).toEqual(["Sign in"]);
  expect(push).not.toHaveBeenCalled();
});

test("a sign-up that Clerk wants more for, or a session with a task left, says so", async () => {
  const signUp = playSignUp({
    password: () => {
      signUp.missingFields = ["protect_check"];
      return Promise.resolve(OK);
    },
  });
  const screen = visit(SignUpScreen, { signUp });
  await screen.fill(details);
  expect(screen.text()).toContain("safety check");
  expect(screen.pressable()).toEqual(["Sign up"]);

  const withTask = playSignIn({ finalize: started({ key: "setup-mfa" }) });
  const signIn = visit(SignInScreen, { signIn: withTask });
  await signIn.fill(right);
  expect(signIn.text()).toContain("one more step");
  expect(signIn.pressable()).toEqual(["Sign in"]);
  expect(push).not.toHaveBeenCalled();
});

test("a blocked attempt shows Clerk's own message as text, with its reference and link", async () => {
  const blocked = (meta: object) => () =>
    Promise.resolve(refused("action_blocked", undefined, meta));
  const message = {
    title: "We stopped this sign-up",
    description: "Too many came from <b>your network</b>.",
    trace_id: "ref-42",
    link_text: "Get help",
  };
  const show = async (meta: object) => {
    const signUp = playSignUp({ password: blocked(meta) });
    const screen = visit(SignUpScreen, { signUp });
    await screen.fill(details);
    expect(screen.pressable()).toEqual(["Sign up"]);
    return screen.html();
  };
  const html = await show({ ...message, link_url: "https://help.example/1" });
  expect(html).toContain("We stopped this sign-up");
  expect(html).toContain("&lt;b&gt;your network&lt;/b&gt;");
  expect(html).toContain("ref-42");
  expect(html).toContain('href="https://help.example/1"');
  expect(await show({ ...message, link_url: "javascript:alert(1)" })).toContain(
    "We stopped this sign-up",
  );
  expect(
    await show({ ...message, link_url: "javascript:alert(1)" }),
  ).not.toContain("javascript:");
  expect(await show({})).toContain("Clerk says action_blocked");

  const signIn = playSignIn({ password: blocked(message) });
  const screen = visit(SignInScreen, { signIn });
  await screen.fill(right);
  expect(screen.text()).toContain("We stopped this sign-up");
});

test.each([
  [
    "an error of a field that is not on the screen",
    () => Promise.resolve(refused("form_param_unknown", "strategy")),
    "Clerk says form_param_unknown",
  ],
  [
    "a call that never got an answer",
    () => Promise.reject(new TypeError("Failed to fetch")),
    "Check your connection",
  ],
])("%s is told above the button", async (_, password, words) => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const screen = visit(SignInScreen, { signIn: playSignIn({ password }) });
  await screen.fill(right);
  expect(screen.html()).toMatch(new RegExp(`role="alert"[^>]*>[^<]*${words}`));
  expect(screen.pressable()).toEqual(["Sign in"]);
});

test("signing up asks for the emailed code, takes a second try at it, and goes in", async () => {
  const signUp = playSignUp();
  const screen = visit(SignUpScreen, { signUp }, `${SITE}/apps/new`);
  await screen.fill({ ...details, email_address: "taken@example.com" });
  expect(screen.html()).toMatch(/id="email_address-problem"[^>]*>This email/);
  expect(signUp.verifications.sendEmailCode).not.toHaveBeenCalled();

  await screen.fill(details);
  expect(signUp.verifications.sendEmailCode).toHaveBeenCalledOnce();
  expect(screen.text()).toContain(EMAIL);
  expect(autofill(screen.html())).toEqual(["one-time-code"]);

  await screen.enterCode("000000");
  expect(screen.html()).toMatch(/id="code-problem"[^>]*>This code is not/);
  expect(push).not.toHaveBeenCalled();
  await screen.enterCode(" 123 456 ");
  expect(push.mock.calls).toEqual([["/apps/new"]]);
});

test("a session that could not be started is tried again without the used code", async () => {
  const finalize = vi
    .fn<SignUp["finalize"]>()
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockImplementation(started());
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const signUp = playSignUp({ finalize });
  const screen = visit(SignUpScreen, { signUp });
  await screen.fill(details);
  await screen.enterCode(CODE);
  expect(screen.text()).toContain("Check your connection");
  await screen.enterCode(CODE);
  expect(signUp.verifications.verifyEmailCode).toHaveBeenCalledOnce();
  expect(push).toHaveBeenCalledWith("/");
});

test("a new code can be asked for after 30 seconds, and then again after 30 more", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 0 });
  const signUp = playSignUp();
  const { sendEmailCode } = signUp.verifications;
  const screen = visit(SignUpScreen, { signUp });
  await screen.fill(details);
  const NEW = "I need a new code";
  expect(screen.text()).toContain(`${NEW} (30 s)`);
  vi.setSystemTime(29_000);
  expect(screen.text()).toContain(`${NEW} (1 s)`);
  expect(screen.pressable()).not.toContain(NEW);
  vi.setSystemTime(30_000);
  expect(screen.pressable()).toContain(NEW);

  vi.mocked(sendEmailCode).mockResolvedValueOnce(refused("too_many_requests"));
  await screen.askNewCode();
  expect(screen.text()).toContain("Too many tries");
  expect(screen.pressable()).toContain(NEW);

  await screen.askNewCode();
  expect(sendEmailCode).toHaveBeenCalledTimes(3);
  expect(screen.text()).toContain(`${NEW} (30 s)`);
});

test("a mistyped email is corrected on the same sign-up", async () => {
  const signUp = playSignUp();
  const screen = visit(SignUpScreen, { signUp });
  await screen.fill({ ...details, email_address: "priya@exmaple.com" });
  await screen.enterCode("000000");
  screen.useOtherEmail();
  expect(screen.pressable()).toEqual(["Sign up"]);
  expect(screen.html()).not.toContain("problem");
  await screen.fill(details);
  expect(signUp.password).toHaveBeenLastCalledWith({
    emailAddress: EMAIL,
    password: PASSWORD,
  });
  expect(signUp.verifications.sendEmailCode).toHaveBeenCalledTimes(2);
  expect(screen.text()).toContain(EMAIL);
  await screen.enterCode(CODE);
  expect(push).toHaveBeenCalledWith("/");
});

test("a forgotten password is replaced with the emailed code, and that signs in", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 0 });
  const signIn = playSignIn();
  const { sendCode, submitPassword } = signIn.resetPasswordEmailCode;
  const screen = visit(ForgotPasswordScreen, { signIn }, `${SITE}/messages`);
  await screen.fill({ identifier: "nobody@example.com" });
  expect(screen.html()).toMatch(/id="identifier-problem"[^>]*>No account/);
  expect(sendCode).not.toHaveBeenCalled();
  await screen.fill({ identifier: EMAIL });
  expect(sendCode).toHaveBeenCalledOnce();

  await screen.enterCode("000000");
  expect(screen.html()).toMatch(/id="code-problem"[^>]*>This code is not/);
  vi.setSystemTime(30_000);
  await screen.askNewCode();
  expect(sendCode).toHaveBeenCalledTimes(2);
  screen.useOtherEmail();
  expect(screen.html()).toContain(`value="${EMAIL}"`);
  await screen.fill({ identifier: EMAIL });
  await screen.enterCode(CODE);
  expect(autofill(screen.html())).toEqual(["new-password"]);

  vi.mocked(submitPassword).mockResolvedValueOnce(
    refused("form_password_pwned", "password"),
  );
  await screen.fill({ password: "password1" });
  expect(screen.html()).toMatch(
    /id="password-problem"[^>]*>Clerk says form_password_pwned/,
  );
  await screen.fill({ password: "a better one" });
  expect(submitPassword).toHaveBeenLastCalledWith({
    password: "a better one",
    signOutOfOtherSessions: true,
  });
  expect(push.mock.calls).toEqual([["/messages"]]);
});
