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
      sender: { select: { id: true, kind: true, name: true } },
      deliveries: {
        orderBy: { number: "asc" },
        include: {
          app: { select: { id: true, name: true, pausedByOwnerAt: true } },
          route: {
            select: {
              isOn: true,
              state: true,
              heldUpTo: true,
              pauseEndedAt: true,
            },
          },
          tries: { orderBy: { startedAt: "asc" } },
          earlierRuns: true,
        },
      },
    },
  });
}
