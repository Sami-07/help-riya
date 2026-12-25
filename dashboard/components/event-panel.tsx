import type { findEventPanel } from "database/event-panel";
import { cn } from "cn";
import type { ReactNode } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { when } from "@/lib/when";
import { CannotResend } from "./cannot-resend";
import { WaitingLink } from "./waiting-link";
import { Payload } from "./payload";
import { ResendOne } from "./resend-one";
import { SidePanel } from "./side-panel";
import { StateWord } from "./state-word";
import { TimesInMono } from "./times-in-mono";

type Event = NonNullable<Awaited<ReturnType<typeof findEventPanel>>>;
type Delivery = Event["deliveries"][number];

export function EventPanel({
  event,
  timeZone,
  closeHref,
  failureHref,
  beside,
}: {
  event: Event;
  timeZone: string;
  closeHref: string;
  /** The panel of the outage it was opened from. */
  failureHref?: string | undefined;
  /** `NewerOlder`, which may come later than the event itself. */
  beside: ReactNode;
}) {
  return (
    <SidePanel closeHref={closeHref}>
      <SheetHeader className="pr-12">
        <SheetDescription className="break-words">
          {event.sender.name} sent{" "}
          {event.type ? (
            <span className="font-mono">{event.type}</span>
          ) : (
            "this event"
          )}
          , arrived{" "}
          <TimesInMono>{when(event.receivedAt, timeZone)}</TimesInMono>
        </SheetDescription>
        <SheetTitle className="break-words">
          {event.title ?? "Event"}
        </SheetTitle>
        <p className="text-xs break-all text-muted-foreground">
          {event.customer}
          {event.orderNumber && `, order ${event.orderNumber}`}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
          {failureHref && (
            <WaitingLink
              href={failureHref}
              scroll={false}
              className="inline-flex items-center gap-1.5 underline underline-offset-2"
            >
              Back to the failure
            </WaitingLink>
          )}
          <div className="ml-auto flex items-center gap-2">{beside}</div>
        </div>
      </SheetHeader>
      <Tabs defaultValue="deliveries" className="px-4 pb-28">
        <TabsList>
          <TabsTrigger value="deliveries">Deliveries</TabsTrigger>
          <TabsTrigger value="payload">Payload</TabsTrigger>
          <TabsTrigger value="headers">Headers</TabsTrigger>
        </TabsList>
        <TabsContent value="deliveries" className="space-y-5 pt-2">
          {event.deliveries.map((delivery) => (
            <DeliveryBlock
              key={delivery.id}
              delivery={delivery}
              timeZone={timeZone}
            />
          ))}
          {event.deliveries.length === 0 && (
            <p className="text-muted-foreground">
              This event is saved. It went to no app, because none was ticked
              for {event.sender.name} when it arrived.
            </p>
          )}
        </TabsContent>
        <TabsContent value="payload" className="pt-2">
          {event.payload ? (
            <>
              {event.isTooLongLaidOut && (
                <p className="mb-2 text-muted-foreground">
                  Laid out line by line, this payload would be more than 5 times
                  as long, so it is shown as it arrived.
                </p>
              )}
              {/* A new event starts cut short again. */}
              <Payload key={event.id} text={event.payload} />
            </>
          ) : (
            <p className="text-muted-foreground">
              {event.payload === null
                ? "The body of this event is not text, so it can't be shown here. Your apps get it exactly as it arrived."
                : "The body of this event is empty."}
            </p>
          )}
        </TabsContent>
        <TabsContent value="headers" className="space-y-3 pt-2">
          <dl className="grid grid-cols-1 gap-x-4 gap-y-1 font-mono text-xs sm:grid-cols-[14rem_minmax(0,1fr)]">
            {event.headers.map(({ name, value }, index) => (
              <div key={index} className="contents">
                <dt className="break-all text-muted-foreground">{name}</dt>
                <dd className="mb-1 break-all sm:mb-0">{value}</dd>
              </div>
            ))}
          </dl>
          <p className="font-mono text-xs break-all text-muted-foreground">
            Event ID {event.id}
            {event.senderEventId && (
              <>
                <br />
                {event.sender.name}&apos;s ID {event.senderEventId}
              </>
            )}
          </p>
        </TabsContent>
      </Tabs>
    </SidePanel>
  );
}

export function NewerOlder({
  newerHref = null,
  olderHref = null,
  position,
}: {
  newerHref?: string | null;
  olderHref?: string | null;
  /** For example "3 of 118". An event that the filters leave out has none. */
  position?: string | null;
}) {
  return (
    <>
      {position && (
        <span className="text-xs text-muted-foreground">{position}</span>
      )}
      <Beside href={newerHref}>Newer</Beside>
      <Beside href={olderHref}>Older</Beside>
    </>
  );
}

function Beside({ href, children }: { href: string | null; children: string }) {
  if (!href)
    return (
      <Button size="xs" variant="outline" disabled>
        {children}
      </Button>
    );
  return (
    <WaitingLink
      href={href}
      replace
      scroll={false}
      className={buttonVariants({ size: "xs", variant: "outline" })}
    >
      {children}
    </WaitingLink>
  );
}

function DeliveryBlock({
  delivery: { id, app, route, isRouteOn, state, isSendingAgain, history },
  timeZone,
}: {
  delivery: Delivery;
  timeZone: string;
}) {
  return (
    <section className="rounded-md border p-3">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h3 className="min-w-0 font-medium break-words">{app.name}</h3>
        <StateWord state={state} isSendingAgain={isSendingAgain} />
        {state !== "waiting" && (
          <div className="ml-auto flex flex-wrap items-center justify-end gap-2 text-xs">
            {isRouteOn ? (
              <ResendOne deliveryId={id} isStuck={state === "stuck"} />
            ) : (
              <CannotResend size="xs">
                Can&apos;t re-send. You turned off {route}.
              </CannotResend>
            )}
          </div>
        )}
      </div>
      <ol className="space-y-1.5">
        {history.map(({ at, words, ms, replyText, aboutReply, isResult }) => (
          <li
            key={`${String(at.getTime())} ${words}`}
            className="grid grid-cols-[4.25rem_minmax(0,1fr)] gap-x-3 text-sm"
          >
            <time
              dateTime={at.toISOString()}
              className="pt-0.5 font-mono text-xs text-muted-foreground"
            >
              {when(at, timeZone, true)}
            </time>
            <div>
              <p
                className={cn(
                  "break-words",
                  !isResult && "text-muted-foreground",
                )}
              >
                <TimesInMono>{words}</TimesInMono>
                {ms !== null && (
                  <span className="text-muted-foreground">
                    {" "}
                    in {ms.toLocaleString("en-IN")} ms
                  </span>
                )}
              </p>
              {aboutReply && (
                <p className="text-xs text-muted-foreground">{aboutReply}</p>
              )}
              {replyText && (
                <Collapsible>
                  <CollapsibleTrigger
                    render={
                      <Button
                        variant="link"
                        size="xs"
                        className="px-0 text-muted-foreground"
                      />
                    }
                  >
                    What the app sent back
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <pre className="mt-1 max-h-60 overflow-auto rounded-md bg-muted p-2 font-mono text-xs leading-5 break-all whitespace-pre-wrap">
                      {replyText}
                    </pre>
                  </CollapsibleContent>
                </Collapsible>
              )}
            </div>
          </li>
        ))}
      </ol>
      {history.length === 0 && (
        <p className="text-muted-foreground">Not sent to the app yet.</p>
      )}
    </section>
  );
}
