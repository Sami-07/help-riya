import type { PrismaClient } from "./generated/client.ts";

/** An app of the account with each of its routes: its state, how many deliveries it holds and the app's last reply. */
export async function findApp(
  prisma: PrismaClient,
  accountId: string,
  appId: string,
) {
  const app = await prisma.app.findUnique({
    where: { id: appId, accountId },
    include: {
      routes: {
        orderBy: { id: "asc" },
        include: { sender: { select: { kind: true, name: true } } },
      },
    },
  });
  if (!app) return null;
  const routes = await Promise.all(
    app.routes.map(async (route) => ({
      ...route,
      held:
        route.state === "paused"
          ? await prisma.delivery.count({
              where: { routeId: route.id, state: "waiting" },
            })
          : 0,
      lastReply: await prisma.try.findFirst({
        where: { delivery: { routeId: route.id }, finishedAt: { not: null } },
        orderBy: { finishedAt: "desc" },
        select: {
          finishedAt: true,
          outcome: true,
          replyCode: true,
          reason: true,
          replyText: true,
        },
      }),
    })),
  );
  return { ...app, routes };
}
