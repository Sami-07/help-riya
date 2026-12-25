import { findMessages, STUCK_LINK } from "database/message";
import { rules } from "database/rules";
import Link from "next/link";
import { readShown, ShowOlder, type ShowParams } from "@/components/show-older";
import { getAccount, prisma } from "@/lib/account";
import { eventsHref } from "@/lib/events-address";
import { keepLastGood } from "@/lib/keep-last-good";
import { when } from "@/lib/time";

export default keepLastGood(async function MessagesPage({
  searchParams,
}: {
  searchParams: ShowParams;
}) {
  const { id: accountId, timeZone } = await getAccount();
  const { messages, total, emailsStartAgainAt } = await findMessages(
    prisma,
    accountId,
    await readShown(searchParams),
  );
  return (
    <div className="max-w-xl space-y-8">
      <h1 className="text-3xl font-semibold tracking-tight">Messages</h1>
      {emailsStartAgainAt && (
        <p role="status" className="rounded-lg border px-3 py-3 text-sm">
          Email limit reached for today. New messages appear here but are not
          emailed until {when(emailsStartAgainAt, timeZone)}.
        </p>
      )}
      <div className="space-y-3">
        <ul className="divide-y rounded-lg border text-sm">
          {messages.map((message) => (
            <Message key={message.id} message={message} timeZone={timeZone} />
          ))}
          {total === 0 && (
            <li className="px-3 py-3 text-muted-foreground">
              No messages yet. You get one when an app keeps failing, when it
              works again, and when an event is stuck.
            </li>
          )}
        </ul>
        <ShowOlder href="/messages" shown={messages.length} total={total} />
      </div>
    </div>
  );
});

type Message = Awaited<ReturnType<typeof findMessages>>["messages"][number];

function Message({
  message,
  timeZone,
}: {
  message: Message;
  timeZone: string | null;
}) {
  const paragraphs = message.body.split("\n\n");
  // The last one is the text of the link to the app.
  const linkText = paragraphs.pop();
  const email = emailState(message);
  return (
    <li className="space-y-3 px-3 py-3">
      <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between sm:gap-6">
        <h2 className="min-w-0 font-medium break-words">{message.subject}</h2>
        <time
          dateTime={message.createdAt.toISOString()}
          className="shrink-0 font-mono text-xs text-muted-foreground"
        >
          {when(message.createdAt, timeZone)}
        </time>
      </div>
      {paragraphs.map((text, index) => (
        <p key={index} className="break-words whitespace-pre-line">
          {text.split(STUCK_LINK).map((part, place) =>
            place % 2 === 0 ? (
              part
            ) : (
              <Link
                key={place}
                href={eventsHref({ state: "stuck", app: message.app.id })}
                className="underline underline-offset-4"
              >
                {part}
              </Link>
            ),
          )}
        </p>
      ))}
      <p>
        <Link
          href={`/apps/${message.app.id}`}
          className="underline underline-offset-4"
        >
          {linkText}
        </Link>
      </p>
      {email && <p className="break-words text-muted-foreground">{email}</p>}
    </li>
  );
}

function emailState({ outcome, refusal }: Message) {
  switch (outcome) {
    case "no_real_inbox":
      return "Not emailed. This login has no real inbox. Sign up with your own email to get this by email.";
    case "limit_reached":
      return `Not emailed. The limit of ${String(rules.emailsPerAccount)} emails in 24 hours was reached.`;
    case "refused":
      return refusal
        ? `Not emailed. Resend, our email service, refused it: “${refusal}”`
        : "Not emailed. Resend, our email service, did not answer.";
    case null:
      return refusal
        ? `Not emailed yet. Resend, our email service, takes no email from us now: “${refusal}” The email goes out when we have repaired that.`
        : "The email is on its way.";
    case "emailed":
      return null;
  }
}
