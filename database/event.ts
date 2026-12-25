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

type Delivery = NonNullable<
  Awaited<ReturnType<typeof findEvent>>
>["deliveries"][number];

/** Whether it was held, the pause of its route is over, and its app has not answered it since. */
export function isSendingAgain({
  number,
  state,
  app,
  route,
  resentAt,
  tries,
}: Pick<Delivery, "number" | "state" | "resentAt"> & {
  app: Pick<Delivery["app"], "pausedByOwnerAt">;
  route: Pick<
    Delivery["route"],
    "isOn" | "state" | "heldUpTo" | "pauseEndedAt"
  >;
  tries: Pick<Delivery["tries"][number], "finishedAt">[];
}) {
  const { heldUpTo, pauseEndedAt } = route;
  if (state !== "waiting" || !heldUpTo || !pauseEndedAt) return false;
  if (!route.isOn || route.state === "paused" || app.pausedByOwnerAt)
    return false;
  return (
    number <= heldUpTo &&
    !resentAt.some((at) => at > pauseEndedAt) &&
    !tries.some(({ finishedAt }) => finishedAt && finishedAt > pauseEndedAt)
  );
}
