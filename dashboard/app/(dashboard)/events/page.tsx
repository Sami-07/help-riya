import { findEventPanel } from "database/event-panel";
import {
  countEventsByState,
  endOfSearch,
  findEvents,
  findNewerAndOlder,
  findPlace,
  prepareSearch,
  SlowSearch,
} from "database/events";
import { findOutageApp, findOutageTimes } from "database/outage";
import { findSearchProblem, readSearch } from "database/event-text";
import { rules } from "database/rules";
import { findTestBatch } from "database/test-batch";
import { cn } from "cn";
import { setTimeout as sleep } from "node:timers/promises";
import { Suspense, type ReactNode } from "react";
import { EventList } from "@/components/event-list";
import { EventPanel, NewerOlder } from "@/components/event-panel";
import { WaitingLink } from "@/components/waiting-link";
import { Message } from "@/components/message";
import { PageLoading } from "@/components/page-loading";
import { Settled } from "@/components/settled";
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
  MORE_AT_A_TIME,
  readEventsAddress,
  type EventsAddress,
} from "@/lib/events-address";
import { keepLastGood } from "@/lib/keep-last-good";
import { when } from "@/lib/when";

/** So long an event waits for its neighbours, so that its buttons do not blink. */
const WAIT_FOR_NEIGHBOURS_MS = 300;
const STATES = ["stuck", "waiting", "delivered", "not_sent"] as const;

type Props = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};
type Reading = ReturnType<typeof readList>;

/** The list and the panel are read each on its own, so that a slow search never keeps an event from opening. */
export default async function EventsPage({ searchParams }: Props) {
  const address = readEventsAddress(await searchParams);
  const { event: openId, search } = address;
  const problem = search && findSearchProblem(search);
  if (problem)
    return (
      <Message>
        <span className="text-foreground">{problem}</span>
      </Message>
    );
  const reading = readList(address);
  // Whoever waits for it tells about its failure.
  reading.catch(() => undefined);
  return (
    <>
      {openId && (
        <OpenEvent address={address} openId={openId} reading={reading} />
      )}
      <Suspense fallback={<PageLoading />}>
        <Settled
          address={eventsHref({ ...address, event: undefined })}
          coming={List({ address, reading })}
        />
      </Suspense>
    </>
  );
}

async function readList(address: EventsAddress) {
  const searchUntil = endOfSearch();
  const { id: accountId } = await getAccount();
  const olderThan = address.olderThan
    ? await findPlace(prisma, accountId, address.olderThan)
    : null;
  const filters = { ...filtersOf(address), ...(olderThan && { olderThan }) };
  const reader = prismaFor(filters);
  const inTime = { ...filters, searchUntil };
  const prepared = await prepareSearch(reader, accountId, inTime);
  const list = findEvents(reader, accountId, prepared, address.show);
  list.catch(() => undefined);
  return { olderThan, filters, reader, prepared, list };
}

const readTimeZone = async () => {
  const { id: accountId, timeZone } = await getAccount();
  // The browser's is saved the moment a new account first opens the dashboard.
  return { accountId, timeZone: timeZone ?? "UTC" };
};

const listOf = (address: EventsAddress) => ({
  ...address,
  event: undefined,
  show: undefined,
});

const List = keepLastGood(EventsListed, {
  keyOf: ({ address }) => eventsHref(listOf(address)),
});

async function EventsListed({
  address,
  reading,
}: {
  address: EventsAddress;
  reading: Reading;
}) {
  const { event: openId } = address;
  const filtered = listOf(address);
  const { state, app, sender, outage, batch } = filtered;
  const search = address.search && readSearch(address.search);
  const { accountId, timeZone } = await readTimeZone();
  const { olderThan, filters, reader, prepared, list } = await reading;
  const hasOtherFilters =
    state || app || sender || outage || batch || olderThan;
  const [
    { senders, apps },
    { count, events },
    perState,
    sent,
    times,
    outageAppId,
  ] = await Promise.all([
    getSendersAndApps(),
    list,
    countEventsByState(reader, accountId, prepared),
    batch ? findTestBatch(prisma, accountId, batch) : null,
    outage ? findOutageTimes(prisma, accountId, outage, timeZone) : null,
    outage ? findOutageApp(prisma, accountId, outage) : undefined,
  ]);
  const left = count - events.length;
  const next = Math.min(
    MORE_AT_A_TIME,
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
            Sent from Test
            {sent && (
              <TimesInMono>{`, ${when(sent.sentAt, timeZone)}`}</TimesInMono>
            )}{" "}
            ×
          </Chip>
        )}
        {olderThan && (
          <Chip href={eventsHref({ ...filtered, olderThan: undefined })} isOn>
            Older than{" "}
            <TimesInMono>{when(olderThan.receivedAt, timeZone)}</TimesInMono> ×
          </Chip>
        )}
        {outage && (
          <Chip href={eventsHref({ ...filtered, outage: undefined })} isOn>
            Waited {times ? <TimesInMono>{times}</TimesInMono> : "in an outage"}{" "}
            ×
          </Chip>
        )}
        {search && (
          <Chip href={eventsHref({ ...filtered, search: undefined })} isOn>
            <span className="flex gap-1">
              <span className="truncate">“{search}”</span>×
            </span>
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
          // Without a plain name the title is the type already.
          type: event.title === event.type ? null : event.type,
          deliveries: Object.fromEntries(
            event.deliveries.map((one) => [one.appId, one]),
          ),
        }))}
        total={count}
        apps={apps.map(({ id, name }) => ({ id, name }))}
        filters={filters}
        outageAppId={outageAppId}
        openId={openId}
        emptyText={
          search
            ? `Nothing found for “${search}”${hasOtherFilters ? " with the other filters on" : ""}. Search looks through all of each event, and finds an event by its full ID. Try a shorter part of the text.`
            : hasOtherFilters
              ? "No event matches. Search looks through all of each event, and finds an event by its full ID."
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
          href={eventsHref({ ...filtered, olderThan: events.at(-1)?.id })}
          className={buttonVariants({ variant: "outline" })}
        >
          Go on with the {left.toLocaleString("en-IN")} older
        </WaitingLink>
      )}
    </div>
  );
}

const OpenEvent = keepLastGood(EventOpened, {
  keyOf: ({ openId }) => openId,
  orElse: (
    <p role="status" className="mb-4 text-sm text-trouble">
      The event could not be read. Trying again.
    </p>
  ),
});

async function EventOpened({
  address,
  openId,
  reading,
}: {
  address: EventsAddress;
  openId: string;
  reading: Reading;
}) {
  const { accountId, timeZone } = await readTimeZone();
  const beside = findBeside(accountId, openId, reading);
  const [open, isBesideThere] = await Promise.all([
    findEventPanel(prisma, accountId, openId, timeZone),
    Promise.race([
      beside.then(() => true),
      sleep(WAIT_FOR_NEIGHBOURS_MS, false),
    ]),
  ]);
  return (
    open && (
      <EventPanel
        event={open}
        timeZone={timeZone}
        closeHref={eventsHref({ ...address, event: undefined })}
        beside={
          // With the key of another event it does not wait for the old one's neighbours to be replaced.
          <Suspense
            key={isBesideThere ? "there" : openId}
            fallback={<NewerOlder />}
          >
            <Neighbours address={address} beside={beside} />
          </Suspense>
        }
      />
    )
  );
}

async function Neighbours({
  address,
  beside,
}: {
  address: EventsAddress;
  beside: ReturnType<typeof findBeside>;
}) {
  const found = await beside;
  const hrefTo = (event: string | null | undefined) =>
    event ? eventsHref({ ...address, event }) : null;
  return (
    <NewerOlder
      newerHref={hrefTo(found?.newer)}
      olderHref={hrefTo(found?.older)}
      position={
        found?.place
          ? `${found.place.toLocaleString("en-IN")} of ${found.count.toLocaleString("en-IN")}`
          : null
      }
    />
  );
}

/** Null when they could not be read. The event itself opens all the same. */
async function findBeside(accountId: string, openId: string, reading: Reading) {
  try {
    const { reader, prepared, list } = await reading;
    const [beside, { count }] = await Promise.all([
      findNewerAndOlder(reader, accountId, prepared, openId),
      list,
    ]);
    return { ...beside, count };
  } catch (error) {
    if (!(error instanceof SlowSearch))
      console.error("The events beside the open one could not be read:", error);
    return null;
  }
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
