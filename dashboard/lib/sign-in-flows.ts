import type { useClerk, useSignIn, useSignUp } from "@clerk/nextjs";
import { CannotGoOn, problemsOf, type Problem } from "./clerk-problems";

export type FormState = {
  step: "start" | "code" | "new password";
  /** Where the code was sent. */
  email: string;
  codeSentAt: number;
  working: "form" | "new code" | null;
  problems: Problem[];
};

export const START: FormState = {
  step: "start",
  email: "",
  codeSentAt: 0,
  working: null,
  problems: [],
};

export type Show = (change: Partial<FormState>) => void;

/** How to open the page that comes after signing in. */
export type Enter = { path: () => string; push: (path: string) => void };

type Answer = Promise<{ error: Error | null }>;
type Finalize = (params: {
  navigate: (params: {
    session: { currentTask?: { key: string } };
    decorateUrl: (url: string) => string;
  }) => void;
}) => Answer;

/** The parts that are used here of what Clerk's `useSignIn` gives. */
export type SignIn = {
  status: ReturnType<typeof useSignIn>["signIn"]["status"];
  password: (params: { emailAddress: string; password: string }) => Answer;
  create: (params: { identifier: string }) => Answer;
  resetPasswordEmailCode: {
    sendCode: () => Answer;
    verifyCode: (params: { code: string }) => Answer;
    submitPassword: (params: {
      password: string;
      signOutOfOtherSessions: boolean;
    }) => Answer;
  };
  finalize: Finalize;
};

/** The parts that are used here of what Clerk's `useSignUp` gives. */
export type SignUp = {
  status: ReturnType<typeof useSignUp>["signUp"]["status"];
  unverifiedFields: string[];
  missingFields: string[];
  password: (params: { emailAddress: string; password: string }) => Answer;
  verifications: {
    sendEmailCode: () => Answer;
    verifyEmailCode: (params: { code: string }) => Answer;
  };
  finalize: Finalize;
};

const SAFETY_CHECK =
  "We could not finish a safety check. Reload the page and try again.";
const SECOND_STEP =
  "This account asks for a second step to sign in, and Catchup does not have that step yet.";

const WHY_NOT_SIGNED_IN: Partial<Record<SignIn["status"], string>> = {
  needs_second_factor: SECOND_STEP,
  needs_client_trust: SECOND_STEP,
  needs_protect_check: SAFETY_CHECK,
  needs_new_password:
    "This account needs a new password. Set one with “Forgot password?”.",
};

const notSignedIn = ({ status }: SignIn) =>
  new CannotGoOn(
    WHY_NOT_SIGNED_IN[status] ??
      "This sign-in could not be finished. Reload the page and try again.",
  );

const notSignedUp = ({ missingFields }: SignUp) =>
  new CannotGoOn(
    missingFields.includes("protect_check")
      ? SAFETY_CHECK
      : "This sign-up could not be finished. Reload the page and try again.",
  );

/** Clerk refuses other sites, and lets through every address under our own domain. Only this site is opened here. */
export function pathAfter(
  clerk: Pick<
    ReturnType<typeof useClerk>,
    "buildAfterSignInUrl" | "buildAfterSignUpUrl"
  >,
  after: "sign-in" | "sign-up",
  redirectUrl?: string,
) {
  const params = new URLSearchParams(
    redirectUrl ? { redirect_url: redirectUrl } : {},
  );
  const { origin } = window.location;
  const url = new URL(
    after === "sign-in"
      ? clerk.buildAfterSignInUrl({ params })
      : clerk.buildAfterSignUpUrl({ params }),
    origin,
  );
  return url.origin === origin ? url.pathname + url.search + url.hash : "/";
}

const SENT_ON_AT = "catchup-sent-on-at";
const SENT_BACK_WITHIN_MS = 10_000;

/** Opens the page for someone already signed in, once. A server that cannot see the login sends them straight back, and doing it again would go round forever. */
export function sendOn(path: string, replace: (path: string) => void) {
  const { sessionStorage } = window;
  const last = Number(sessionStorage.getItem(SENT_ON_AT));
  if (Date.now() - last < SENT_BACK_WITHIN_MS) return;
  sessionStorage.setItem(SENT_ON_AT, String(Date.now()));
  replace(path);
}

async function must(answer: Answer) {
  const { error } = await answer;
  if (error) throw error;
}

/** Does what a press asks for and never rejects: what went wrong is shown. */
async function press(
  show: Show,
  working: "form" | "new code",
  act: () => Promise<Partial<FormState>>,
) {
  show({ working, problems: [] });
  try {
    show({ working: null, ...(await act()) });
  } catch (error) {
    show({ working: null, problems: problemsOf(error) });
  }
}

/** As in https://clerk.com/docs/guides/development/custom-flows/authentication/email-password */
async function enterCatchup(
  attempt: { finalize: Finalize },
  enter: Enter,
): Promise<Partial<FormState>> {
  const tasks: string[] = [];
  await must(
    attempt.finalize({
      navigate: ({ session, decorateUrl }) => {
        if (session.currentTask) {
          tasks.push(session.currentTask.key);
          return;
        }
        const url = decorateUrl(enter.path());
        if (url.startsWith("http")) window.location.href = url;
        else enter.push(url);
      },
    }),
  );
  if (tasks.length > 0)
    throw new CannotGoOn(
      "This account needs one more step before it can be used, and Catchup does not have that step yet.",
    );
  // It stays busy until the next page is there.
  return { working: "form" };
}

const withoutSpaces = (code: string) => code.replace(/\s/g, "");

export function signInWithPassword(
  signIn: SignIn,
  emailAddress: string,
  password: string,
  show: Show,
  enter: Enter,
) {
  return press(show, "form", async () => {
    await must(signIn.password({ emailAddress, password }));
    if (signIn.status !== "complete") throw notSignedIn(signIn);
    return enterCatchup(signIn, enter);
  });
}

/** Also corrects the email of a sign-up that waits for its code. */
export function startSignUp(
  signUp: SignUp,
  emailAddress: string,
  password: string,
  show: Show,
  enter: Enter,
) {
  return press(show, "form", async () => {
    await must(signUp.password({ emailAddress, password }));
    if (signUp.status === "complete") return enterCatchup(signUp, enter);
    if (
      signUp.status !== "missing_requirements" ||
      signUp.missingFields.length > 0 ||
      !signUp.unverifiedFields.includes("email_address")
    )
      throw notSignedUp(signUp);
    await must(signUp.verifications.sendEmailCode());
    return { step: "code", email: emailAddress, codeSentAt: Date.now() };
  });
}

export function finishSignUp(
  signUp: SignUp,
  code: string,
  show: Show,
  enter: Enter,
) {
  return press(show, "form", async () => {
    // Already complete when only the session could not be started. A code works once.
    if (signUp.status !== "complete")
      await must(
        signUp.verifications.verifyEmailCode({ code: withoutSpaces(code) }),
      );
    if (signUp.status !== "complete") throw notSignedUp(signUp);
    return enterCatchup(signUp, enter);
  });
}

export function startReset(signIn: SignIn, emailAddress: string, show: Show) {
  return press(show, "form", async () => {
    await must(signIn.create({ identifier: emailAddress }));
    if (signIn.status !== "needs_first_factor") throw notSignedIn(signIn);
    await must(signIn.resetPasswordEmailCode.sendCode());
    return { step: "code", email: emailAddress, codeSentAt: Date.now() };
  });
}

export function checkResetCode(signIn: SignIn, code: string, show: Show) {
  return press(show, "form", async () => {
    await must(
      signIn.resetPasswordEmailCode.verifyCode({ code: withoutSpaces(code) }),
    );
    if (signIn.status !== "needs_new_password") throw notSignedIn(signIn);
    return { step: "new password" };
  });
}

export function finishReset(
  signIn: SignIn,
  password: string,
  show: Show,
  enter: Enter,
) {
  return press(show, "form", async () => {
    // Already complete when only the session could not be started.
    if (signIn.status !== "complete")
      await must(
        signIn.resetPasswordEmailCode.submitPassword({
          password,
          signOutOfOtherSessions: true,
        }),
      );
    if (signIn.status !== "complete") throw notSignedIn(signIn);
    return enterCatchup(signIn, enter);
  });
}

export function sendNewCode(send: () => Answer, show: Show) {
  return press(show, "new code", async () => {
    await must(send());
    return { codeSentAt: Date.now() };
  });
}
