import { isClerkAPIResponseError } from "@clerk/nextjs/errors";

export type Problem = {
  /** What Clerk calls the field, as in "email_address". Without it the problem belongs to no field. */
  field?: string;
  text: string;
  link?: { href: string; text: string };
};

// Clerk's codes: https://clerk.com/docs/guides/development/errors/frontend-api
const IN_OUR_WORDS: Record<string, string | undefined> = {
  factor_not_found: "The password of this account cannot be reset by email.",
  form_code_incorrect: "This code is not right.",
  form_identifier_exists: "This email already has an account. Sign in instead.",
  form_identifier_not_found: "No account uses this email.",
  form_password_incorrect: "This password is not right.",
  form_password_or_identifier_incorrect:
    "The email or the password is not right.",
  protect_check_execution_failed:
    "We could not finish a safety check. Reload the page and try again.",
  protect_check_script_load_failed:
    "We could not load a safety check. Reload the page and try again.",
  session_exists: "You are already signed in. Reload the page to go on.",
  too_many_requests:
    "Too many tries in a short time. Wait a little and try again.",
  verification_expired: "This code has expired. Ask for a new one.",
  verification_failed: "Too many wrong codes. Ask for a new one.",
};

/** Clerk refused nothing, and still these screens cannot go on. The message is for the person who signs in. */
export class CannotGoOn extends Error {}

type ClerkApiError = {
  code: string;
  message: string;
  longMessage?: string;
  meta?: {
    paramName?: string;
    title?: string;
    description?: string;
    traceId?: string;
    linkUrl?: string;
    linkText?: string;
  };
};

/** https://clerk.com/docs/nextjs/guides/development/custom-flows/authentication/bot-sign-up-protection#handle-a-block */
function blockOf({ message, longMessage, meta }: ClerkApiError): Problem {
  const { title, description, traceId, linkUrl, linkText } = meta ?? {};
  const words = [title, description].filter(Boolean).join(". ");
  const reference = traceId ? ` Reference: ${traceId}` : "";
  return {
    text: (words || longMessage || message) + reference,
    ...(linkUrl?.startsWith("https://") && {
      link: { href: linkUrl, text: linkText ?? linkUrl },
    }),
  };
}

export function problemsOf(error: unknown): Problem[] {
  if (error instanceof CannotGoOn) return [{ text: error.message }];
  if (isClerkAPIResponseError(error) && error.errors.length > 0)
    return error.errors.map((one: ClerkApiError) =>
      one.code === "action_blocked"
        ? blockOf(one)
        : {
            field: one.meta?.paramName,
            text: IN_OUR_WORDS[one.code] ?? one.longMessage ?? one.message,
          },
    );
  console.error(error);
  const code = error instanceof Error && "code" in error ? error.code : null;
  return [
    {
      text:
        IN_OUR_WORDS[String(code)] ??
        "Something went wrong on the way. Check your connection and try again.",
    },
  ];
}
