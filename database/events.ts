import type {
  DeliveryState,
  Event,
  Prisma,
  PrismaClient,
  SenderKind,
} from "./generated/client.ts";
import { isSendingAgain } from "./event.ts";
import { decoded, textOf } from "./event-text.ts";
import { customerOf, LARGEST_BODY_NAMED, titleOf } from "./event-title.ts";
import { rules } from "./rules.ts";

/** In characters. */
export const SHORTEST_SEARCH = 3;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export type EventFilters = {
  state?: DeliveryState;
  appId?: string;
  senderId?: string;
  /** Only on the way of senders that are on for the app, the ones that can be re-sent. */
  isRouteOn?: true;
  testBatchId?: string;
  /** As it was typed: the whole of our ID or of the sender's, or else text anywhere in the body. Too short finds nothing. */
  search?: string;
  /** When the search gives up. All reads of one page have the same end, so she never waits longer than one search. */
  searchUntil?: number;
};

/**
 * The newest events of the account that match, up to the limit, and how many match in all. With the ID of an event the
 * list starts after that one. `left` is how many older ones follow.
 */
export async function findEvents(
  prisma: PrismaClient,
  accountId: string,
  filters: EventFilters,
  limit: number,
  olderThanId?: string,
) {
  const where = matching(accountId, filters);
  const start = olderThanId
    ? await prisma.event.findUnique({
        where: { id: olderThanId, accountId },
        select: { id: true, receivedAt: true },
      })
    : null;
  const listed = start ? { ...where, ...olderThan(start) } : where;
  const [count, inList, events] = await Promise.all([
    inTime(prisma, filters, (tx) => tx.event.count({ where })),
    start
      ? inTime(prisma, filters, (tx) => tx.event.count({ where: listed }))
      : null,
    inTime(prisma, filters, (tx) =>
      tx.event.findMany({
        where: listed,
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
    left: (inList ?? count) - events.length,
    olderThan: start?.receivedAt ?? null,
    events: (await withTitles(prisma, events)).map((event) => ({
      ...event,
      deliveries: event.deliveries.map((delivery) => ({
        id: delivery.id,
        state: delivery.state,
        appId: delivery.appId,
        isSendingAgain: isSendingAgain(delivery),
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
 * stop waiting for the answer, and leave Postgres busy.
 */
export async function inTime<Result>(
  prisma: PrismaClient,
  { search, searchUntil = endOfSearch() }: EventFilters,
  query: (tx: Prisma.TransactionClient) => Promise<Result>,
) {
  if (search === undefined) return query(prisma);
  const msLeft = () => Math.max(0, searchUntil - Date.now());
  try {
    return await prisma.$transaction(
      async (tx) => {
        const ms = msLeft();
        // For Postgres 0 is no limit at all.
        if (ms === 0) throw new SlowSearch();
        await tx.$queryRaw`select set_config('statement_timeout', ${`${String(ms)}ms`}, true)`;
        return query(tx);
      },
      { maxWait: msLeft() + 1_000, timeout: msLeft() + 1_000 },
    );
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

/** The text to search for, or null when what was typed is too short. */
export function readSearch(typed: string) {
  // Postgres refuses a text with a zero byte.
  const text = typed.replaceAll("\0", "").trim();
  return Array.from(decoded(text)).length < SHORTEST_SEARCH ? null : text;
}

/** How many events the list would hold for each state, with the other filters left as they are. */
export async function countEventsByState(
  prisma: PrismaClient,
  accountId: string,
  filters: EventFilters,
) {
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
  filters: EventFilters,
  eventId: string,
) {
  const event = await prisma.event.findUnique({
    where: { id: eventId, accountId },
    select: { receivedAt: true },
  });
  if (!event) return { place: null, newer: null, older: null };
  const { receivedAt } = event;
  const where = matching(accountId, filters);
  const isNewer = {
    ...where,
    receivedAt: { gte: receivedAt },
    OR: [
      { receivedAt: { gt: receivedAt } },
      { receivedAt, id: { gt: eventId } },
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
        where: { ...where, ...olderThan({ id: eventId, receivedAt }) },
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

// The time on its own makes Postgres start at this event. With the "or" alone it reads from the end of the list.
const olderThan = ({ id, receivedAt }: { id: string; receivedAt: Date }) => ({
  receivedAt: { lte: receivedAt },
  OR: [{ receivedAt: { lt: receivedAt } }, { receivedAt, id: { lt: id } }],
});

/** With a state and an app, one delivery has to match both: "Stuck, Orders app" is stuck on the way to Orders app. */
export function matching(
  accountId: string,
  { state, appId, senderId, isRouteOn, testBatchId, search }: EventFilters,
) {
  return {
    accountId,
    senderId,
    testBatchId,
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
    // Inside AND, because a caller may add an OR of its own.
    AND: search === undefined ? undefined : { OR: holding(search) },
  } satisfies Prisma.EventWhereInput;
}

function holding(typed: string) {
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
      bodyText: {
        // Prisma leaves the characters that LIKE reads as "anything" as they are.
        contains: decoded(search).replace(/[\\%_]/g, "\\$&"),
      },
      // An ID finds only its own events, not the ones that mention it.
      account: { events: { none: { OR: withThisId } } },
    },
  ] satisfies Prisma.EventWhereInput[];
}
