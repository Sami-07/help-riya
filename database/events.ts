import type {
  DeliveryState,
  Prisma,
  PrismaClient,
  SenderKind,
} from "./generated/client.ts";
import { customerOf, LARGEST_BODY_NAMED, titleOf } from "./event-title.ts";
import { rules } from "./rules.ts";

export type EventFilters = {
  state?: DeliveryState;
  appId?: string;
  senderId?: string;
  testBatchId?: string;
  /** Only what comes after this event in the list, which has the newest first. */
  olderThan?: { id: string; receivedAt: Date };
  /** Only the events that waited in this outage. */
  outageId?: string;
};

/** The newest events of the account that match, up to the limit, and how many match in all. */
export async function findEvents(
  prisma: PrismaClient,
  accountId: string,
  filters: EventFilters,
  limit: number,
) {
  const atMost = Math.min(limit, rules.eventsListedAtMost);
  const [count, found] = await Promise.all([
    countMatching(prisma, accountId, filters),
    Promise.all(
      groupsMatching(accountId, filters).map((where) =>
        prisma.event.findMany({
          where,
          orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
          take: atMost,
          select: {
            id: true,
            receivedAt: true,
            type: true,
            customerEmail: true,
            sender: { select: { id: true, kind: true, name: true } },
            deliveries: {
              orderBy: { number: "asc" },
              select: { id: true, state: true, appId: true },
            },
          },
        }),
      ),
    ),
  ]);
  const events = found.flat().sort(newestFirst).slice(0, atMost);
  return { count, events: await withTitles(prisma, events) };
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
  const bodies = await prisma.$queryRaw<{ id: string; bodyText: string }[]>`
    select id, "bodyText" from "Event"
    where id = any(${events.map(({ id }) => id)}::uuid[])
      and type is not null and octet_length(body) <= ${LARGEST_BODY_NAMED}`;
  const bodyOf = new Map(bodies.map(({ id, bodyText }) => [id, bodyText]));
  return events.map((event) => {
    const bodyText = bodyOf.get(event.id) ?? null;
    return {
      ...event,
      title: titleOf(event.sender, event.type, bodyText),
      customer: customerOf(event, bodyText),
    };
  });
}

/** How many events the list would hold for each state, with the other filters left as they are. */
export async function countEventsByState(
  prisma: PrismaClient,
  accountId: string,
  filters: EventFilters,
) {
  const count = (state: DeliveryState) =>
    countMatching(prisma, accountId, { ...filters, state });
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
  const event = await findPlace(prisma, accountId, eventId);
  if (!event) return { place: null, newer: null, older: null };
  const { receivedAt } = event;
  const isNewer = {
    receivedAt: { gte: receivedAt },
    OR: [
      { receivedAt: { gt: receivedAt } },
      { receivedAt, id: { gt: eventId } },
    ],
  };
  const isOlder = isOlderThan(event);
  const select = { id: true, receivedAt: true };
  const groups = groupsMatching(accountId, filters);
  const [matches, countNewer, newer, older] = await Promise.all([
    countMatching(prisma, accountId, filters, { id: eventId }),
    countMatching(prisma, accountId, filters, isNewer),
    Promise.all(
      groups.map((where) =>
        prisma.event.findFirst({
          where: { ...where, ...isNewer },
          orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
          select,
        }),
      ),
    ),
    Promise.all(
      groups.map((where) =>
        prisma.event.findFirst({
          where: { ...where, ...isOlder },
          orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
          select,
        }),
      ),
    ),
  ]);
  const found = (events: typeof newer) =>
    events.flatMap((event) => event ?? []).sort(newestFirst);
  return {
    place: matches ? countNewer + 1 : null,
    newer: found(newer).at(-1)?.id ?? null,
    older: found(older)[0]?.id ?? null,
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

type Placed = { id: string; receivedAt: Date };
const newestFirst = (one: Placed, other: Placed) =>
  other.receivedAt.getTime() - one.receivedAt.getTime() ||
  (one.id < other.id ? 1 : -1);

/**
 * The deliveries that waited in an outage, in groups that have none in common: one for each way to have waited in it.
 * With an "or" of the three Postgres would go through every event of the account. Without an outage it is one group of all.
 */
export function groupsThatWaited(
  outageId: string | undefined,
): Prisma.DeliveryWhereInput[] {
  if (!outageId) return [{}];
  const isNotAtItsEnd = {
    OR: [{ outageId: null }, { outageId: { not: outageId } }],
  };
  return [
    { outageId },
    { AND: isNotAtItsEnd, earlierRuns: { some: { outageId } } },
    // Held as well, but nothing is written on it yet.
    {
      AND: isNotAtItsEnd,
      earlierRuns: { none: { outageId } },
      state: "waiting",
      route: { outageId, state: "paused" },
      tries: { none: { outcome: null } },
    },
  ];
}

/** The events that match, in groups that have no event in common: an outage is of one app, so an event waited in it once. */
const groupsMatching = (accountId: string, filters: EventFilters) =>
  groupsThatWaited(filters.outageId).map((waited) =>
    matching(accountId, filters, waited),
  );

async function countMatching(
  prisma: PrismaClient,
  accountId: string,
  filters: EventFilters,
  also: Prisma.EventWhereInput = {},
) {
  const counts = await Promise.all(
    groupsMatching(accountId, filters).map((where) =>
      prisma.event.count({ where: { ...where, ...also } }),
    ),
  );
  return counts.reduce((sum, one) => sum + one, 0);
}

/** With a state and an app, one delivery has to match both: "Stuck, Orders app" is stuck on the way to Orders app. */
export function matching(
  accountId: string,
  { state, appId, senderId, outageId, testBatchId, olderThan }: EventFilters,
  waited: Prisma.DeliveryWhereInput = outageId
    ? { OR: groupsThatWaited(outageId) }
    : {},
) {
  return {
    accountId,
    senderId,
    testBatchId,
    // Inside AND, because a caller may add an ID, a time or an OR of its own.
    AND: olderThan && isOlderThan(olderThan),
    // An event only goes to apps of its own account. Naming the account keeps Postgres from reading everyone's deliveries.
    deliveries:
      state || appId || outageId
        ? {
            some: {
              state,
              appId,
              app: { accountId },
              AND: waited,
            },
          }
        : undefined,
  } satisfies Prisma.EventWhereInput;
}
