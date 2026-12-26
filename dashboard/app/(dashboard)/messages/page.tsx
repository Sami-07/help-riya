import { cn } from "cn";
import type { MessageKind } from "database/client";
import { findMessages } from "database/message";
import { rules } from "database/rules";
import Link from "next/link";
import { readShown, ShowOlder, type ShowParams } from "@/components/show-older";
import { StatusWord, type Status } from "@/components/status-word";
import { TimesInMono } from "@/components/times-in-mono";
import { buttonVariants } from "@/components/ui/button";
import { getAccount, prisma } from "@/lib/account";
import { keepLastGood } from "@/lib/keep-last-good";
import { splitAtLinks } from "@/lib/message-links";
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
  const [first, ...others] = messages.map(emailState);
  const trueOfAll =
    first &&
    first.tag !== ON_ITS_WAY &&
    others.every((other) => other?.text === first.text)
      ? first.text
      : null;
  return (
    <div className="max-w-4xl space-y-8">
      <h1 className="text-3xl font-semibold tracking-tight">Messages</h1>
      {emailsStartAgainAt && (
        <p role="status" className="rounded-lg border px-3 py-3 text-sm">
          Email limit reached for today. New messages appear here but are not
          emailed until {when(emailsStartAgainAt, timeZone)}.
        </p>
      )}
      <div className="space-y-3">
        {trueOfAll && (
          <p className="text-sm break-words text-muted-foreground">
            {trueOfAll}
          </p>
        )}
        <ul className="divide-y rounded-lg border text-sm">
          {messages.map((message) => (
            <Message
              key={message.id}
              message={message}
              timeZone={timeZone}
              email={trueOfAll ? null : emailState(message)}
            />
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

const STATUSES: Record<MessageKind, Status> = {
  failing: "Failing",
  still_failing: "Failing",
  stopped_trying: "Stopped trying",
  working_again: "Recovered",
  stuck_events: "Stuck",
  paused_by_owner: "Paused by you",
};

/** Only the subject says so. It is as the worker writes it. */
const IS_RATE_LIMITED =
  / is (still rate limited|rate limited\. .+ (is|are) waiting)$/;

function Message({
  message,
  timeZone,
  email,
}: {
  message: Message;
  timeZone: string | null;
  email: ReturnType<typeof emailState>;
}) {
  const { kind, subject, body, createdAt, app } = message;
  const paragraphs = body.split("\n\n");
  // The last one is the text of the link to the app.
  const toApp = { text: paragraphs.pop(), href: `/apps/${app.id}` };
  const parts = paragraphs.map((text) => splitAtLinks(text, app.id));
  const detail = detailOf(kind, subject, paragraphs);
  const toDo = paragraphs.find((text) => TO_DO.some((one) => one.test(text)));
  const toStuck = parts.flat().find(({ href }) => href)?.href;
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 gap-y-2 px-4 py-3.5 sm:grid-cols-[7.5rem_minmax(0,1fr)_auto]">
      <StatusWord
        status={IS_RATE_LIMITED.test(subject) ? "Rate limited" : STATUSES[kind]}
      />
      <div className="text-right text-xs text-muted-foreground sm:order-last">
        <time dateTime={createdAt.toISOString()} className="font-mono">
          {when(createdAt, timeZone)}
        </time>
        {email && <p>{email.tag}</p>}
      </div>
      <div className="col-span-2 min-w-0 space-y-1 break-words sm:col-span-1">
        <h2 className="font-medium">{subject}</h2>
        <p className="text-muted-foreground">
          <TimesInMono>{detail}</TimesInMono>
        </p>
        {toDo && toDo !== detail && (
          <p className="text-muted-foreground">{toDo}</p>
        )}
        <p>
          <Link href={toStuck ?? toApp.href} className={LINK}>
            {toStuck ? "See the stuck events" : toApp.text}
          </Link>
        </p>
        <details className="group">
          <summary
            className={cn(
              buttonVariants({ variant: "link", size: "xs" }),
              "cursor-pointer px-0 text-muted-foreground",
            )}
          >
            <span className="group-open:hidden">Show full message</span>
            <span className="hidden group-open:inline">Hide full message</span>
          </summary>
          <div className="space-y-3 pt-1">
            {parts.map((texts, index) => (
              <p key={index} className="whitespace-pre-line">
                {texts.map(({ text, href }) =>
                  href ? (
                    <Link key={href} href={href} className={LINK}>
                      {text}
                    </Link>
                  ) : (
                    text
                  ),
                )}
              </p>
            ))}
            <p>
              <Link href={toApp.href} className={LINK}>
                {toApp.text}
              </Link>
            </p>
            {email && <p className="text-muted-foreground">{email.text}</p>}
          </div>
        </details>
      </div>
    </li>
  );
}

const LINK = "underline underline-offset-4";
const ON_ITS_WAY = "Email on its way";
const STILL_PAUSED = " and it is still paused";

/** The paragraphs that ask the owner to do something, as the worker writes them. The other kinds ask in their first one. */
const TO_DO = [
  // Messages from before the button said "Send all" say "Resume".
  /^We have stopped trying .+\. (Its|Their) events are saved\. Press (Send all|Resume) when the app is fixed\.$/,
  /^(The|Each) stuck event failed \d+ times and we stopped trying\. Re-send (it|them) in Catchup when the app is ready\.$/,
  /^The (event is|events are) saved\. Re-send (it|them) in Catchup when the app is ready\.$/,
];

/** What the message tells first, without what its subject says already. */
function detailOf(kind: MessageKind, subject: string, paragraphs: string[]) {
  // The first one of these repeats the subject, and the next one has the app's last reply.
  const text = paragraphs[kind === "stuck_events" ? 1 : 0] ?? "";
  const said = subject.replace(/^\[.*?\] /, "");
  if (kind === "paused_by_owner") {
    // The text has the time of the pause in the middle of the subject's words.
    const start = said.slice(0, -STILL_PAUSED.length);
    const end = text.indexOf(STILL_PAUSED, start.length);
    return said.endsWith(STILL_PAUSED) && text.startsWith(start) && end >= 0
      ? `Paused${text.slice(start.length, end)}${text.slice(end + STILL_PAUSED.length)}`
      : text;
  }
  if (!text.startsWith(said)) return text;
  const left = text.slice(said.length).replace(/^[,.] /, "");
  return left.charAt(0).toUpperCase() + left.slice(1);
}

/** What to say about the email of a message, with a short tag for its row. */
function emailState({ outcome, refusal }: Message) {
  switch (outcome) {
    case "no_real_inbox":
      return {
        tag: "Not emailed",
        text: "Not emailed. This login has no real inbox. Sign up with your own email to get this by email.",
      };
    case "limit_reached":
      return {
        tag: "Not emailed",
        text: `Not emailed. The limit of ${String(rules.emailsPerAccount)} emails in 24 hours was reached.`,
      };
    case "refused":
      return {
        tag: "Not emailed",
        text: refusal
          ? `Not emailed. Resend, our email service, refused it: “${refusal}”`
          : "Not emailed. Resend, our email service, did not answer.",
      };
    case null:
      return refusal
        ? {
            tag: "Not emailed yet",
            text: `Not emailed yet. Resend, our email service, takes no email from us now: “${refusal}” The email goes out when we have repaired that.`,
          }
        : { tag: ON_ITS_WAY, text: "The email is on its way." };
    case "emailed":
      return null;
  }
}
