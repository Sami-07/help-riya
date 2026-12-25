import type { Prisma } from "database/client";

const SENDER = "Catchup <notify@alerts.trycatchup.cloud>";
const ANSWER_WAIT_MS = 10_000;

const {
  RESEND_API_KEY,
  RESEND_BASE_URL = "https://api.resend.com",
  DASHBOARD_URL,
} = process.env;

type Message = Prisma.MessageGetPayload<{ include: { account: true } }>;

/**
 * Asks Resend to send the email of a message. Asking again with the same message sends nothing new. Null means that
 * Resend gave no answer that counts, so it is to be asked again.
 */
export async function askResend(message: Message) {
  try {
    const reply = await fetch(`${RESEND_BASE_URL}/emails`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${String(RESEND_API_KEY)}`,
        "Content-Type": "application/json",
        "User-Agent": "catchup",
        "Idempotency-Key": message.id,
      },
      body: JSON.stringify(emailOf(message)),
      signal: AbortSignal.timeout(ANSWER_WAIT_MS),
    });
    const answer = (await reply.json()) as Partial<
      Record<"id" | "name" | "message", string>
    >;
    if (reply.ok)
      return { outcome: "emailed" as const, resendId: answer.id ?? null };
    // An email with this key went out before, with other words in it.
    if (answer.name === "invalid_idempotent_request")
      return { outcome: "emailed" as const };
    if (
      reply.status >= 500 ||
      answer.name === "rate_limit_exceeded" ||
      answer.name === "concurrent_idempotent_requests"
    )
      throw new Error(`${String(reply.status)} ${answer.message ?? ""}`);
    return {
      outcome: "refused" as const,
      refusal: answer.message ?? String(reply.status),
    };
  } catch (error) {
    console.error("Resend did not take an email, asking again later:", error);
    return null;
  }
}

function emailOf({ appId, subject, body, account }: Message) {
  const link = new URL(`/apps/${appId}`, DASHBOARD_URL).href;
  const paragraphs = body.split("\n\n");
  const linkText = paragraphs.pop() ?? "";
  return {
    from: SENDER,
    to: [account.email],
    subject,
    text: `${body}: ${link}`,
    html: [
      ...paragraphs.map((text) => escape(text).replaceAll("\n", "<br>")),
      `<a href="${link}">${escape(linkText)}</a>`,
    ]
      .map((text) => `<p>${text}</p>`)
      .join("\n"),
  };
}

const escape = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
