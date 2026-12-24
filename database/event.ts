import type { PrismaClient } from "./generated/client.ts";

/** An event of the account with its deliveries, one per app, and every try of each. */
export function findEvent(
  prisma: PrismaClient,
  accountId: string,
  eventId: string,
) {
  return prisma.event.findUnique({
    where: { id: eventId, accountId },
    include: {
      deliveries: {
        orderBy: { number: "asc" },
        include: {
          app: { select: { name: true } },
          tries: { orderBy: { startedAt: "asc" } },
        },
      },
    },
  });
}
