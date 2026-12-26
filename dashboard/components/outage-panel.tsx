import type { findOutagePanel } from "database/outage-panel";
import { cn } from "cn";
import type { ComponentProps } from "react";
import { buttonVariants } from "@/components/ui/button";
import {
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { tryAppNow } from "@/lib/actions";
import { eventsHref, SHOWN_AT_A_TIME } from "@/lib/events-address";
import { homeHref } from "@/lib/home-address";
import { when } from "@/lib/when";
import { CodeNote } from "./code-note";
import { WaitingLink } from "./waiting-link";
import { ResendSelected } from "./resend-selected";
import { SidePanel } from "./side-panel";
import { StateWord } from "./state-word";
import { TryNowButton } from "./try-now-button";

type Outage = NonNullable<Awaited<ReturnType<typeof findOutagePanel>>>;

export function OutagePanel({
  outage,
  hasGithubSender,
  timeZone,
  show,
  onPageOfApp,
  tryNow,
}: {
  outage: Outage;
  hasGithubSender: boolean;
  timeZone: string;
  show: number;
  /** The app whose page it is on. Without it the panel is on Home. */
  onPageOfApp?: string;
  /** Only while the app fails and we still try. */
  tryNow:
    | Pick<ComponentProps<typeof TryNowButton>, "isBeingTried" | "lastReplyAt">
    | undefined;
}) {
  const { id, app, overAt, events, customers, resendable } = outage;
  const left = outage.waited - events.length;
  return (
    <SidePanel closeHref={homeHref({ app: onPageOfApp })}>
      <SheetHeader className="pr-12">
        <SheetTitle className="break-words">{outage.title}</SheetTitle>
        <SheetDescription className="break-words">
          {outage.summary} {outage.message}
        </SheetDescription>
      </SheetHeader>
      <div className="space-y-5 px-4 pb-28">
        <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {overAt ? (
            <Stat label="Waited" value={outage.waited} />
          ) : (
            <Stat
              label="Waiting"
              value={outage.waiting}
              className="text-warn"
            />
          )}
          <Stat label="Delivered" value={outage.delivered} />
          <Stat
            label="Stuck"
            value={outage.stuck}
            className={outage.stillStuck > 0 ? "text-trouble" : undefined}
          />
          <Stat
            label="Customers"
            value={
              customers.eventsWithNoEmail === 0
                ? customers.known
                : customers.known === 0
                  ? "Unknown"
                  : `${customers.known.toLocaleString("en-IN")}+`
            }
          />
        </dl>
        <div className="space-y-1 break-words">
          <p>{customers.sentence}</p>
          {overAt && outage.waiting > 0 && (
            <p>{outage.waiting.toLocaleString("en-IN")} still waiting.</p>
          )}
          {outage.resentSince && <p>{outage.resentSince}</p>}
          <CodeNote
            appId={app.id}
            code={outage.code}
            hasGithubSender={hasGithubSender}
          />
          {outage.lastReply && (
            <p>Last reply from the app: {outage.lastReply}.</p>
          )}
        </div>
        <div className="flex flex-wrap gap-2 empty:hidden">
          {/* Always here, so that its answer stays when nothing is left to re-send. */}
          <ResendSelected
            number={resendable.length}
            selection={{
              filters: { state: "stuck", appId: app.id },
              eventIds: resendable,
            }}
            alwaysAsks
            size="default"
          >
            Re-send {resendable.length.toLocaleString("en-IN")} stuck
          </ResendSelected>
          {tryNow && (
            <TryNowButton
              isBeingTried={tryNow.isBeingTried}
              lastReplyAt={tryNow.lastReplyAt}
              size="default"
              action={tryAppNow.bind(null, app.id)}
            />
          )}
        </div>
        <ol className="max-h-[32rem] space-y-1.5 overflow-y-auto border-l pl-3">
          {outage.steps.map(({ at, text }, index) => (
            <li
              key={index}
              className="grid grid-cols-[4.25rem_minmax(0,1fr)] gap-x-2"
            >
              <time
                dateTime={at.toISOString()}
                className="pt-0.5 font-mono text-xs text-muted-foreground"
              >
                {when(at, timeZone, true)}
              </time>
              <span className="break-words">{text}</span>
            </li>
          ))}
        </ol>
        <section>
          <div className="mb-1 flex flex-wrap items-baseline justify-between gap-x-3">
            <h3 className="font-medium">Events</h3>
            <WaitingLink
              href={eventsHref({ outage: id, app: app.id })}
              className="inline-flex items-center gap-1.5 text-xs underline underline-offset-2"
            >
              {outage.openAll}
            </WaitingLink>
          </div>
          <ul className="divide-y border-y text-xs">
            {events.map((event) => (
              <li key={event.id}>
                <WaitingLink
                  href={homeHref({
                    app: onPageOfApp,
                    outage: id,
                    show,
                    event: event.id,
                  })}
                  scroll={false}
                  className="relative grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-0.5 py-1.5 hover:bg-muted/50 sm:grid-cols-[auto_minmax(0,1fr)_minmax(0,10rem)_auto] [&>svg]:absolute [&>svg]:top-2 [&>svg]:-left-3.5"
                >
                  <time
                    dateTime={event.receivedAt.toISOString()}
                    className="order-last text-right font-mono text-muted-foreground sm:order-none"
                  >
                    {when(event.receivedAt, timeZone)}
                  </time>
                  <span className="truncate">{event.title ?? "Event"}</span>
                  <span className="order-3 truncate text-muted-foreground sm:order-none">
                    {event.customer}
                  </span>
                  <span className="text-right">
                    <StateWord
                      state={event.state}
                      isSendingAgain={event.isSendingAgain}
                    />
                  </span>
                </WaitingLink>
              </li>
            ))}
          </ul>
          {left > 0 && (
            <WaitingLink
              href={homeHref({
                app: onPageOfApp,
                outage: id,
                show: show + SHOWN_AT_A_TIME,
              })}
              replace
              scroll={false}
              className={cn(
                buttonVariants({ variant: "outline", size: "sm" }),
                "mt-3",
              )}
            >
              {left > SHOWN_AT_A_TIME
                ? `Show ${String(SHOWN_AT_A_TIME)} older of the ${left.toLocaleString("en-IN")} left`
                : `Show the ${String(left)} older`}
            </WaitingLink>
          )}
        </section>
      </div>
    </SidePanel>
  );
}

function Stat({
  label,
  value,
  className,
}: {
  label: string;
  value: number | string;
  className?: string | undefined;
}) {
  return (
    <div className="rounded-md border px-3 py-2">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={cn("text-lg font-semibold tabular-nums", className)}>
        {value.toLocaleString("en-IN")}
      </dd>
    </div>
  );
}
