import type {
  DeliveryState,
  Event,
  Prisma,
  PrismaClient,
  SenderKind,
} from "./generated/client.ts";
import { isSendingAgain } from "./event.ts";
import {
  readSearch,
  searchableOf,
  searchedTexts,
  textOf,
} from "./event-text.ts";
import { customerOf, LARGEST_BODY_NAMED, titleOf } from "./event-title.ts";
import { rules } from "./rules.ts";

/** What is read of older events in one go. */
const BYTES_AT_ONCE = 16_000_000;
/**
 * Of the whole database, however many copies of the dashboard run. Supabase's pooler has 15 connections for the whole
 * product, and searches must leave most of them for saving events.
 */
export const SEARCHES_AT_ONCE = 6;
const TRY_AGAIN_AFTER_MS = 50;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export type EventFilters = {
  state?: DeliveryState;
  appId?: string;
  senderId?: string;
  /** Only on the way of senders that are on for the app, the ones that can be re-sent. */
  isRouteOn?: true;
  testBatchId?: string;
  /** Only what comes after this event in the list, which has the newest first. */
  olderThan?: { id: string; receivedAt: Date };
  /** As it was typed: the whole of our ID or of the sender's, or else text anywhere in the body. */
  search?: string;
  /** When the search gives up. All reads of one page have the same end, so she never waits longer than one search. */
  searchUntil?: number;
  /** Set by `prepareSearch`. */
  olderIds?: string[];
};

/** The newest events of the account that match, up to the limit, and how many match in all. */
export async function findEvents(
  prisma: PrismaClient,
  accountId: string,
  asked: EventFilters,
  limit: number,
) {
  const filters = await prepareSearch(prisma, accountId, asked);
  const where = matching(accountId, filters);
  const [count, events] = await Promise.all([
    inTime(prisma, filters, (tx) => tx.event.count({ where })),
    inTime(prisma, filters, (tx) =>
      tx.event.findMany({
        where,
        orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
        take: Math.min(limit, rules.eventsListedAtMost),
        select: {
          id: true,
          receivedAt: true,
          type: true,
          customerEmail: true,
          sender: { select: { id: true, kind: true, name: true } },
          deliveries: {
            orderBy: { number: "asc" },
            select: {
              id: true,
              state: true,
              appId: true,
              number: true,
              resentAt: true,
              app: { select: { pausedByOwnerAt: true } },
              route: {
                select: {
                  isOn: true,
                  state: true,
                  heldUpTo: true,
                  pauseEndedAt: true,
                },
              },
              // The last answer tells whether one came since the pause.
              tries: {
                where: { finishedAt: { not: null } },
                orderBy: { finishedAt: "desc" },
                take: 1,
                select: { finishedAt: true },
              },
            },
          },
        },
      }),
    ),
  ]);
  return {
    count,
    events: (await withTitles(prisma, events)).map((event) => ({
      ...event,
      deliveries: event.deliveries.map((delivery) => ({
        id: delivery.id,
        state: delivery.state,
        appId: delivery.appId,
        isSendingAgain: isSendingAgain(delivery),
        canBeResent: delivery.state !== "waiting" && delivery.route.isOn,
      })),
    })),
  };
}

/** The events, each with its title in plain words and whose it is. */
export async function withTitles<
  Listed extends {
    id: string;
    type: string | null;
    customerEmail: string | null;
    sender: { kind: SenderKind };
  },
>(prisma: PrismaClient, events: Listed[]) {
  const bodies = await prisma.$queryRaw<
    Pick<Event, "id" | "headers" | "body">[]
  >`
    select id, headers, body from "Event"
    where id = any(${events.map(({ id }) => id)}::uuid[])
      and type is not null and octet_length(body) <= ${LARGEST_BODY_NAMED}`;
  const savedOf = new Map(bodies.map((saved) => [saved.id, saved]));
  return events.map((event) => {
    const saved = savedOf.get(event.id);
    const bodyText = saved ? textOf({ ...saved, sender: event.sender }) : null;
    return {
      ...event,
      title: titleOf(event.sender, event.type, bodyText),
      customer: customerOf(event, bodyText),
    };
  });
}

/** Its message is what she reads. */
export class SlowSearch extends Error {
  override message = "This search took too long. Type more of the text.";
}

/** For `searchUntil`. */
export const endOfSearch = () => Date.now() + 8_000;

/**
 * Runs a query of these filters. With a search Postgres itself stops it when the time is over: the dashboard would only
 * stop waiting for the answer, and leave Postgres busy. When too many searches run, it waits without a connection.
 */
export async function inTime<Result>(
  prisma: PrismaClient,
  { search, searchUntil = endOfSearch() }: EventFilters,
  query: (tx: Prisma.TransactionClient) => Promise<Result>,
) {
  if (search === undefined) return query(prisma);
  const msLeft = () => Math.max(0, searchUntil - Date.now());
  try {
    for (;;) {
      const answer = await prisma.$transaction(
        async (tx) => {
          const ms = msLeft();
          // For Postgres 0 is no limit at all.
          if (ms === 0) throw new SlowSearch();
          const [turn] = await tx.$queryRaw<{ place: number | null }[]>`
            select set_config('statement_timeout', ${`${String(ms)}ms`}, true), (
              select place from generate_series(1, ${SEARCHES_AT_ONCE}::int) place
              where pg_try_advisory_xact_lock(hashtext('search'), place) limit 1
            ) as place`;
          return turn?.place ? { result: await query(tx) } : null;
        },
        { maxWait: msLeft() + 1_000, timeout: msLeft() + 1_000 },
      );
      if (answer) return answer.result;
      await new Promise((resolve) => setTimeout(resolve, TRY_AGAIN_AFTER_MS));
    }
  } catch (error) {
    if (
      error instanceof Error &&
      // Postgres's code for a query that was stopped, and Prisma's for a transaction that ran or waited too long.
      (error.message.includes("`57014`") ||
        ("code" in error && error.code === "P2028"))
    )
      throw new SlowSearch();
    throw error;
  }
}

/**
 * An event from before there was a search is saved without the signs that its codes stand for, until the worker has been
 * there. Here they are read from the body, so that a search is right from the first moment. The reads of a page share it.
 */
export async function prepareSearch(
  prisma: PrismaClient,
  accountId: string,
  filters: EventFilters,
): Promise<EventFilters> {
  const { search, searchUntil = endOfSearch() } = filters;
  if (search === undefined || filters.olderIds) return filters;
  const texts = searchedTexts(search);
  const olderIds: string[] = [];
  const prepared = { ...filters, searchUntil, olderIds };
  if (texts.length === 0) return prepared;
  const patterns = texts.map((text) => `%${literal(text)}%`);
  // The ones that hold it as it is saved are found without this.
  const parts = await inTime(
    prisma,
    prepared,
    (tx) => tx.$queryRaw<{ ids: string[] }[]>`
      select array_agg(id) as ids from (
        select id, sum(octet_length(body) + 10000) over (order by id) / ${BYTES_AT_ONCE}::int as part
        from "Event"
        where "accountId" = ${accountId}::uuid and not "isTextFiled" and not "isTextReady"
          and ("bodyText" ilike any(${patterns})) is not true
      ) older
      group by part`,
  );
  for (const { ids } of parts) {
    const events = await inTime(prisma, prepared, (tx) =>
      tx.event.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          headers: true,
          body: true,
          sender: { select: { kind: true } },
        },
      }),
    );
    for (const event of events) {
      const text = searchableOf(event);
      if (text && texts.some((one) => text.includes(one)))
        olderIds.push(event.id);
    }
  }
  return prepared;
}

/** How many events the list would hold for each state, with the other filters left as they are. */
export async function countEventsByState(
  prisma: PrismaClient,
  accountId: string,
  asked: EventFilters,
) {
  const filters = await prepareSearch(prisma, accountId, asked);
  const count = (state: DeliveryState) =>
    inTime(prisma, filters, (tx) =>
      tx.event.count({ where: matching(accountId, { ...filters, state }) }),
    );
  const [waiting, delivered, stuck, not_sent] = await Promise.all([
    count("waiting"),
    count("delivered"),
    count("stuck"),
    count("not_sent"),
  ]);
  return { waiting, delivered, stuck, not_sent };
}

/** The place of this event among those that match, and the events next to it. One that does not match has no place. */
export async function findNewerAndOlder(
  prisma: PrismaClient,
  accountId: string,
  asked: EventFilters,
  eventId: string,
) {
  const filters = await prepareSearch(prisma, accountId, asked);
  const event = await findPlace(prisma, accountId, eventId);
  if (!event) return { place: null, newer: null, older: null };
  const { receivedAt } = event;
  const where = matching(accountId, filters);
  const isNewer = {
    AND: [
      where,
      {
        receivedAt: { gte: receivedAt },
        OR: [
          { receivedAt: { gt: receivedAt } },
          { receivedAt, id: { gt: eventId } },
        ],
      },
    ],
  };
  const [matches, countNewer, newer, older] = await Promise.all([
    inTime(prisma, filters, (tx) =>
      tx.event.count({ where: { ...where, id: eventId } }),
    ),
    inTime(prisma, filters, (tx) => tx.event.count({ where: isNewer })),
    inTime(prisma, filters, (tx) =>
      tx.event.findFirst({
        where: isNewer,
        orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
        select: { id: true },
      }),
    ),
    inTime(prisma, filters, (tx) =>
      tx.event.findFirst({
        where: { AND: [where, isOlderThan(event)] },
        orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
        select: { id: true },
      }),
    ),
  ]);
  return {
    place: matches ? countNewer + 1 : null,
    newer: newer?.id ?? null,
    older: older?.id ?? null,
  };
}

/** Where an event of the account stands in the list. */
export function findPlace(prisma: PrismaClient, accountId: string, id: string) {
  return prisma.event.findUnique({
    where: { id, accountId },
    select: { id: true, receivedAt: true },
  });
}

// The time on its own makes Postgres start at this event. With the "or" alone it reads from the end of the list.
const isOlderThan = ({ id, receivedAt }: { id: string; receivedAt: Date }) => ({
  receivedAt: { lte: receivedAt },
  OR: [{ receivedAt: { lt: receivedAt } }, { receivedAt, id: { lt: id } }],
});

/** With a state and an app, one delivery has to match both: "Stuck, Orders app" is stuck on the way to Orders app. */
export function matching(
  accountId: string,
  {
    state,
    appId,
    senderId,
    isRouteOn,
    testBatchId,
    olderThan,
    search,
    olderIds,
    ...unknown
  }: EventFilters,
) {
  // Left out, it would list and re-send events that she did not select.
  for (const name of Object.keys(unknown))
    if (name !== "searchUntil") throw new Error(`There is no filter "${name}"`);
  return {
    accountId,
    senderId,
    testBatchId,
    // Inside AND, because a caller may add an ID, a time or an OR of its own.
    AND: [
      ...(olderThan ? [isOlderThan(olderThan)] : []),
      ...(search === undefined ? [] : [{ OR: holding(search, olderIds) }]),
    ],
    // An event only goes to apps of its own account. Naming the account keeps Postgres from reading everyone's deliveries.
    deliveries:
      state || appId
        ? {
            some: {
              state,
              appId,
              app: { accountId },
              route: isRouteOn && { isOn: true },
            },
          }
        : undefined,
  } satisfies Prisma.EventWhereInput;
}

function holding(typed: string, olderIds: string[] = []) {
  const search = readSearch(typed);
  // Not an empty list: inside AND, Prisma takes an empty OR as "every event".
  if (search === null) return [{ id: { in: [] } }];
  const withThisId = [
    { senderEventId: search },
    ...(UUID.test(search) ? [{ id: search }] : []),
  ];
  return [
    ...withThisId,
    {
      OR: [
        ...searchedTexts(search).flatMap((text) => [
          // Only these are in the index. The few others are read one by one.
          { isTextFiled: true, bodyText: { contains: literal(text) } },
          {
            isTextFiled: false,
            bodyText: { contains: literal(text), mode: "insensitive" as const },
          },
        ]),
        { id: { in: olderIds } },
      ],
      // An ID finds only its own events, not the ones that mention it.
      account: { events: { none: { OR: withThisId } } },
    },
  ] satisfies Prisma.EventWhereInput[];
}

/** Prisma leaves the characters that LIKE reads as "anything" as they are. */
const literal = (text: string) => text.replace(/[\\%_]/g, "\\$&");
