import { findEventPanel } from "database/event-panel";
import {
  countEventsByState,
  endOfSearch,
  findEvents,
  findNewerAndOlder,
  readSearch,
  SHORTEST_SEARCH,
} from "database/events";
import { rules } from "database/rules";
import { findTestBatch } from "database/test-batch";
import { cn } from "cn";
import type { ReactNode } from "react";
import { EventList } from "@/components/event-list";
import { EventPanel } from "@/components/event-panel";
import { WaitingLink } from "@/components/waiting-link";
import { Message } from "@/components/message";
import { stateWords } from "@/components/state-word";
import { TimesInMono } from "@/components/times-in-mono";
import { buttonVariants } from "@/components/ui/button";
import {
  getAccount,
  getSendersAndApps,
  prisma,
  prismaFor,
} from "@/lib/account";
import {
  eventsHref,
  filtersOf,
  readEventsAddress,
  SHOWN_AT_A_TIME,
} from "@/lib/events-address";
import { keepLastGood } from "@/lib/keep-last-good";
import { when } from "@/lib/when";

const STATES = ["stuck", "waiting", "delivered", "not_sent"] as const;

type Props = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default keepLastGood(EventsPage, async ({ searchParams }: Props) => {
  const address = readEventsAddress(await searchParams);
  return eventsHref({ ...address, event: undefined, show: undefined });
});

async function EventsPage({ searchParams }: Props) {
  const address = readEventsAddress(await searchParams);
  const {
    state,
    app,
    sender,
    batch,
    olderThan,
    search: typed,
    event: openId,
    show,
  } = address;
  const search = typed && readSearch(typed);
  if (search === null)
    return (
      <Message>
        “{typed}” is too short to search for. Type at least {SHORTEST_SEARCH}{" "}
        characters.
      </Message>
    );
  const filters = filtersOf(address);
  const reader = prismaFor(filters);
  const inTime = { ...filters, searchUntil: endOfSearch() };
  const { id: accountId, timeZone: savedTimeZone } = await getAccount();
  // The browser's is saved the moment a new account first opens the dashboard.
  const timeZone = savedTimeZone ?? "UTC";
  const [{ senders, apps }, list, perState, sent, open, beside] =
    await Promise.all([
      getSendersAndApps(),
      findEvents(reader, accountId, inTime, show, olderThan),
      countEventsByState(reader, accountId, inTime),
      batch ? findTestBatch(prisma, accountId, batch) : null,
      openId ? findEventPanel(prisma, accountId, openId, timeZone) : null,
      openId ? findNewerAndOlder(reader, accountId, inTime, openId) : null,
    ]);
  const hrefTo = (event: string | null | undefined) =>
    event ? eventsHref({ ...address, event }) : null;
  const { count, left, events } = list;
  const next = Math.min(
    SHOWN_AT_A_TIME,
    left,
    rules.eventsListedAtMost - events.length,
  );
  return (
    <div className="space-y-3">
      <h1 className="sr-only">Events</h1>
      <nav aria-label="Filters" className="flex flex-wrap items-center gap-2">
        <Chip href={eventsHref({ app, sender, search, batch })} isOn={!state}>
          Any state
        </Chip>
        {STATES.map((one) => (
          <Chip
            key={one}
            href={eventsHref({ app, sender, search, batch, state: one })}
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
              state,
              sender,
              batch,
              search,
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
              state,
              app,
              batch,
              search,
              sender: sender === id ? undefined : id,
            })}
            isOn={sender === id}
          >
            {name}
          </Chip>
        ))}
        {batch && (
          <Chip href={eventsHref({ state, app, sender, search })} isOn>
            Sent from Test
            {sent && (
              <TimesInMono>{`, ${when(sent.sentAt, timeZone)}`}</TimesInMono>
            )}{" "}
            ×
          </Chip>
        )}
        {list.olderThan && (
          <Chip href={eventsHref({ state, app, sender, search, batch })} isOn>
            Older than{" "}
            <TimesInMono>{when(list.olderThan, timeZone)}</TimesInMono> ×
          </Chip>
        )}
        {search && (
          <Chip href={eventsHref({ state, app, sender, batch })} isOn>
            <span className="flex gap-1">
              <span className="truncate">“{search}”</span>×
            </span>
          </Chip>
        )}
      </nav>
      <EventList
        // Other filters, and the next part of the list, start with nothing ticked.
        key={eventsHref({ state, app, sender, search, batch, olderThan })}
        rows={events.map((event) => ({
          id: event.id,
          href: eventsHref({ ...address, event: event.id }),
          arrived: when(event.receivedAt, timeZone),
          sender: event.sender.name,
          title: event.title ?? "Event",
          customer: event.customer,
          // Without a plain name the title is the type already.
          type: event.title === event.type ? null : event.type,
          deliveries: Object.fromEntries(
            event.deliveries.map((one) => [one.appId, one]),
          ),
        }))}
        total={count}
        apps={apps.map(({ id, name }) => ({ id, name }))}
        filters={filters}
        openId={openId}
        emptyText={
          search
            ? `Nothing found for “${search}”${state || app || sender || batch || olderThan ? " with the other filters on" : ""}. Search looks through all of each event, and finds an event by its full ID. Try a shorter part of the text.`
            : state || app || sender || batch || olderThan
              ? "No event matches these filters."
              : "No events yet. Each one shows here as soon as a sender sends it."
        }
      />
      {next > 0 && (
        <WaitingLink
          href={eventsHref({ ...address, show: events.length + next })}
          scroll={false}
          className={buttonVariants({ variant: "outline" })}
        >
          {left > next
            ? `Show ${String(next)} more of the ${left.toLocaleString("en-IN")} left`
            : `Show the ${String(left)} left`}
        </WaitingLink>
      )}
      {left > 0 && next <= 0 && (
        <WaitingLink
          href={eventsHref({
            state,
            app,
            sender,
            batch,
            search,
            olderThan: events.at(-1)?.id,
          })}
          className={buttonVariants({ variant: "outline" })}
        >
          Go on with the {left.toLocaleString("en-IN")} older
        </WaitingLink>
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
}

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
    <WaitingLink
      href={href}
      aria-current={isOn ? "true" : undefined}
      className={cn(
        buttonVariants({ size: "xs", variant: isOn ? "default" : "outline" }),
        "max-w-full rounded-full px-2.5 font-normal",
      )}
    >
      <span className="truncate">{children}</span>
    </WaitingLink>
  );
}

const Divider = () => <span className="mx-1 h-4 border-l" />;
