import { findEventPanel } from "database/event-panel";
import {
  countEventsByState,
  findEvents,
  findNewerAndOlder,
  findPlace,
} from "database/events";
import { findOutageTimes } from "database/outage";
import { rules } from "database/rules";
import { findTestBatch } from "database/test-batch";
import { cn } from "cn";
import Link from "next/link";
import type { ReactNode } from "react";
import { EventList } from "@/components/event-list";
import { EventPanel } from "@/components/event-panel";
import { LinkSpinner } from "@/components/link-spinner";
import { stateWords } from "@/components/state-word";
import { buttonVariants } from "@/components/ui/button";
import { getAccount, getSendersAndApps, prisma } from "@/lib/account";
import {
  eventsHref,
  filtersOf,
  readEventsAddress,
  SHOWN_AT_A_TIME,
} from "@/lib/events-address";
import { keepLastGood } from "@/lib/keep-last-good";
import { when } from "@/lib/when";

const STATES = ["stuck", "waiting", "delivered", "not_sent"] as const;

export default keepLastGood(async function EventsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const address = readEventsAddress(await searchParams);
  const { event: openId, show, ...filtered } = address;
  const { state, app, sender, outage, batch } = filtered;
  const { id: accountId, timeZone: savedTimeZone } = await getAccount();
  // The browser's is saved the moment a new account first opens the dashboard.
  const timeZone = savedTimeZone ?? "UTC";
  const olderThan = address.olderThan
    ? await findPlace(prisma, accountId, address.olderThan)
    : null;
  const filters = { ...filtersOf(address), ...(olderThan && { olderThan }) };
  const [
    { senders, apps },
    { count, events },
    perState,
    sent,
    times,
    open,
    beside,
  ] = await Promise.all([
    getSendersAndApps(),
    findEvents(prisma, accountId, filters, show),
    countEventsByState(prisma, accountId, filters),
    batch ? findTestBatch(prisma, accountId, batch) : null,
    outage ? findOutageTimes(prisma, accountId, outage, timeZone) : null,
    openId ? findEventPanel(prisma, accountId, openId, timeZone) : null,
    openId ? findNewerAndOlder(prisma, accountId, filters, openId) : null,
  ]);
  const hrefTo = (event: string | null | undefined) =>
    event ? eventsHref({ ...address, event }) : null;
  const left = count - events.length;
  const next = Math.min(
    SHOWN_AT_A_TIME,
    left,
    rules.eventsListedAtMost - events.length,
  );
  return (
    <div className="space-y-3">
      <h1 className="sr-only">Events</h1>
      <nav aria-label="Filters" className="flex flex-wrap items-center gap-2">
        <Chip
          href={eventsHref({ ...filtered, state: undefined })}
          isOn={!state}
        >
          Any state
        </Chip>
        {STATES.map((one) => (
          <Chip
            key={one}
            href={eventsHref({ ...filtered, state: one })}
            isOn={state === one}
          >
            {stateWords[one]} {perState[one].toLocaleString("en-IN")}
          </Chip>
        ))}
        {apps.length > 0 && <Divider />}
        {apps.map(({ id, name }) => (
          <Chip
            key={id}
            href={eventsHref({
              ...filtered,
              app: app === id ? undefined : id,
            })}
            isOn={app === id}
          >
            → {name}
          </Chip>
        ))}
        {senders.length > 0 && <Divider />}
        {senders.map(({ id, name }) => (
          <Chip
            key={id}
            href={eventsHref({
              ...filtered,
              sender: sender === id ? undefined : id,
            })}
            isOn={sender === id}
          >
            {name}
          </Chip>
        ))}
        {batch && (
          <Chip href={eventsHref({ ...filtered, batch: undefined })} isOn>
            Sent from Test{sent && `, ${when(sent.sentAt, timeZone)}`} ×
          </Chip>
        )}
        {olderThan && (
          <Chip href={eventsHref({ ...filtered, olderThan: undefined })} isOn>
            Older than {when(olderThan.receivedAt, timeZone)} ×
          </Chip>
        )}
        {outage && (
          <Chip href={eventsHref({ ...filtered, outage: undefined })} isOn>
            Waited {times ?? "in an outage"} ×
          </Chip>
        )}
      </nav>
      <EventList
        // Other filters, and the next part of the list, start with nothing ticked.
        key={eventsHref(filtered)}
        rows={events.map((event) => ({
          id: event.id,
          href: eventsHref({ ...address, event: event.id }),
          arrived: when(event.receivedAt, timeZone),
          sender: event.sender.name,
          title: event.title ?? "Event",
          customer: event.customer,
          states: Object.fromEntries(
            event.deliveries.map((one) => [one.appId, one.state]),
          ),
        }))}
        total={count}
        apps={apps.map(({ id, name }) => ({ id, name }))}
        filters={filters}
        openId={openId}
        emptyText={
          state || app || sender || outage || batch || olderThan
            ? "No event matches these filters."
            : "No events yet. Each one shows here as soon as a sender sends it."
        }
      />
      {next > 0 && (
        <Link
          href={eventsHref({ ...address, show: events.length + next })}
          prefetch={false}
          scroll={false}
          className={buttonVariants({ variant: "outline" })}
        >
          {left > next
            ? `Show ${String(next)} more of the ${left.toLocaleString("en-IN")} left`
            : `Show the ${String(left)} left`}
          <LinkSpinner />
        </Link>
      )}
      {left > 0 && next <= 0 && (
        <Link
          href={eventsHref({ ...filtered, olderThan: events.at(-1)?.id })}
          prefetch={false}
          className={buttonVariants({ variant: "outline" })}
        >
          Go on with the {left.toLocaleString("en-IN")} older
          <LinkSpinner />
        </Link>
      )}
      {open && (
        <EventPanel
          event={open}
          timeZone={timeZone}
          closeHref={eventsHref({ ...address, event: undefined })}
          newerHref={hrefTo(beside?.newer)}
          olderHref={hrefTo(beside?.older)}
          position={
            beside?.place
              ? `${beside.place.toLocaleString("en-IN")} of ${count.toLocaleString("en-IN")}`
              : null
          }
        />
      )}
    </div>
  );
});

function Chip({
  href,
  isOn,
  children,
}: {
  href: string;
  isOn: boolean;
  children: ReactNode;
}) {
  return (
    <Link
      href={href}
      prefetch={false}
      aria-current={isOn ? "true" : undefined}
      className={cn(
        "max-w-full truncate rounded-full border px-2.5 py-0.5 text-xs whitespace-nowrap",
        isOn
          ? "border-foreground bg-foreground text-background"
          : "hover:bg-muted",
      )}
    >
      {children}
    </Link>
  );
}

const Divider = () => <span className="mx-1 h-4 border-l" />;
