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
  /** Only on the way of senders that are on for the app, the ones that can be re-sent. */
  isRouteOn?: true;
  testBatchId?: string;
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
    prisma.event.count({ where }),
    start ? prisma.event.count({ where: listed }) : null,
    prisma.event.findMany({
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
          select: { id: true, state: true, appId: true },
        },
      },
    }),
  ]);
  return {
    count,
    left: (inList ?? count) - events.length,
    olderThan: start?.receivedAt ?? null,
    events: await withTitles(prisma, events),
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
    prisma.event.count({
      where: matching(accountId, { ...filters, state }),
    });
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
    prisma.event.count({ where: { ...where, id: eventId } }),
    prisma.event.count({ where: isNewer }),
    prisma.event.findFirst({
      where: isNewer,
      orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
      select: { id: true },
    }),
    prisma.event.findFirst({
      where: { ...where, ...olderThan({ id: eventId, receivedAt }) },
      orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
      select: { id: true },
    }),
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
  { state, appId, senderId, isRouteOn, testBatchId }: EventFilters,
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
  } satisfies Prisma.EventWhereInput;
}
