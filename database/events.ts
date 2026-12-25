import type {
  DeliveryState,
  Prisma,
  PrismaClient,
} from "./generated/client.ts";
import { customerOf, titleOf } from "./event-title.ts";

// The page reads its list every few seconds, so a large body is left where it is and its event is named by its type.
const LARGEST_BODY_READ = 20_000;

export type EventFilters = {
  state?: DeliveryState;
  appId?: string;
  senderId?: string;
};

/** The newest events of the account that match, up to the limit, and how many match in all. */
export async function findEvents(
  prisma: PrismaClient,
  accountId: string,
  filters: EventFilters,
  limit: number,
) {
  const where = matching(accountId, filters);
  const [count, events] = await Promise.all([
    prisma.event.count({ where }),
    prisma.event.findMany({
      where,
      orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
      take: limit,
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
  const bodies = await prisma.$queryRaw<{ id: string; bodyText: string }[]>`
    select id, "bodyText" from "Event"
    where id = any(${events.map(({ id }) => id)}::uuid[])
      and type is not null and octet_length(body) <= ${LARGEST_BODY_READ}`;
  const bodyOf = new Map(bodies.map(({ id, bodyText }) => [id, bodyText]));
  return {
    count,
    events: events.map((event) => {
      const bodyText = bodyOf.get(event.id) ?? null;
      return {
        ...event,
        title: titleOf(event.sender, event.type, bodyText),
        customer: customerOf(event, bodyText),
      };
    }),
  };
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

/** The events next to this one among those that match. It does not have to match itself. */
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
  if (!event) return { newer: null, older: null };
  const { receivedAt } = event;
  const where = matching(accountId, filters);
  const [newer, older] = await Promise.all([
    prisma.event.findFirst({
      where: {
        ...where,
        OR: [
          { receivedAt: { gt: receivedAt } },
          { receivedAt, id: { gt: eventId } },
        ],
      },
      orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
      select: { id: true },
    }),
    prisma.event.findFirst({
      where: {
        ...where,
        OR: [
          { receivedAt: { lt: receivedAt } },
          { receivedAt, id: { lt: eventId } },
        ],
      },
      orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
      select: { id: true },
    }),
  ]);
  return { newer: newer?.id ?? null, older: older?.id ?? null };
}

/** With a state and an app, one delivery has to match both: "Stuck, Orders app" is stuck on the way to Orders app. */
export function matching(
  accountId: string,
  { state, appId, senderId }: EventFilters,
) {
  return {
    accountId,
    senderId,
    deliveries: state || appId ? { some: { state, appId } } : undefined,
  } satisfies Prisma.EventWhereInput;
}
