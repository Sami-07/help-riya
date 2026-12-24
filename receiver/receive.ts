import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { connectionTo, createPrisma } from "database/client";
import { DELIVERY_QUEUE, type DeliveryJob } from "database/queue";
import { rules } from "database/rules";
import pg from "pg";
import { fromPrisma, PgBoss } from "pg-boss";
import { readEvent } from "./read-event.ts";

const REACH_POSTGRES_WITHIN_MS = 3_000;
const TRY_POSTGRES_AGAIN_AFTER_MS = 250;
// Shopify counts an answer after 5 seconds as a failure.
const ANSWER_WITHIN_MS = 4_500;
// Vercel's credential for this project, which it adds to each request. It is not the sender's and must not be stored.
const VERCEL_TOKEN_HEADER = "x-vercel-oidc-token";

export function createReceiver(connectionString: string) {
  const pool = new pg.Pool({
    ...connectionTo(connectionString),
    connectionTimeoutMillis: REACH_POSTGRES_WITHIN_MS,
    query_timeout: REACH_POSTGRES_WITHIN_MS,
  });
  pool.on("error", (error) => {
    console.error("A database connection was lost:", error);
  });
  // Prisma gives a connection back after a rollback that got no answer. Ending it here keeps the pool from using it again.
  pool.on("release", (_error, client) => {
    if (client.getTransactionStatus() !== "I") void client.end();
  });
  const prisma = createPrisma(pool);
  const boss = new PgBoss({
    db: { executeSql: (text, values) => pool.query(text, values) },
    migrate: false,
    supervise: false,
    schedule: false,
    registerInstance: false,
  });
  boss.on("error", (error) => {
    console.error("pg-boss failed:", error);
  });

  // Asks again until Postgres answers or the time is up. Nothing is written here, so asking again is safe.
  async function findSender(token: string) {
    const giveUpAt = Date.now() + REACH_POSTGRES_WITHIN_MS;
    for (;;) {
      try {
        const sender = await prisma.sender.findUnique({
          where: { token },
          include: {
            routes: {
              where: { isOn: true },
              select: { id: true, appId: true },
            },
          },
        });
        await boss.start();
        return sender;
      } catch (error) {
        if (Date.now() + TRY_POSTGRES_AGAIN_AFTER_MS >= giveUpAt) throw error;
        await sleep(TRY_POSTGRES_AGAIN_AFTER_MS);
      }
    }
  }

  async function save(
    kind: string,
    token: string,
    request: Request,
    receivedAt: Date,
  ) {
    const { headers } = request;
    const body = new Uint8Array(await request.arrayBuffer());
    const sender = await findSender(token);
    if (sender?.kind !== kind) return false;

    await prisma.$transaction(
      async (tx) => {
        const event = await tx.event.create({
          data: {
            accountId: sender.accountId,
            senderId: sender.id,
            receivedAt,
            body,
            headers: [...headers].filter(
              ([name]) => name !== VERCEL_TOKEN_HEADER,
            ),
            ...readEvent(sender.kind, headers, body),
          },
          select: { id: true },
        });
        const deliveries = await tx.delivery.createManyAndReturn({
          data: sender.routes.map((route) => ({
            eventId: event.id,
            routeId: route.id,
            appId: route.appId,
            triesLeft: rules.triesPerDelivery,
            nextTryAt: receivedAt,
            jobId: randomUUID(),
          })),
          select: { id: true, number: true, appId: true, jobId: true },
        });
        await boss.insert(
          DELIVERY_QUEUE,
          deliveries.map((delivery) => ({
            id: delivery.jobId ?? undefined,
            data: { deliveryId: delivery.id } satisfies DeliveryJob,
            group: { id: delivery.appId },
            // pg-boss takes the highest priority first, so the oldest delivery goes out first.
            priority: -delivery.number,
          })),
          { db: fromPrisma(tx) },
        );
        // The sender has been told 503 by now, so it will send this event again.
        if (Date.now() > receivedAt.getTime() + ANSWER_WITHIN_MS)
          throw new Error("Saving took too long");
      },
      { maxWait: ANSWER_WITHIN_MS, timeout: ANSWER_WITHIN_MS },
    );
    return true;
  }

  return {
    fetch: async (request: Request) => {
      const receivedAt = new Date();
      if (request.method !== "POST") {
        return new Response("This URL only accepts events.", {
          status: 405,
          headers: { Allow: "POST" },
        });
      }
      const [, kind, token, ...rest] = new URL(request.url).pathname.split("/");
      if (!kind || !token || rest.length > 0) return notFound();

      const answered = new AbortController();
      try {
        const saved = await Promise.race([
          save(kind, token, request, receivedAt),
          sleep(ANSWER_WITHIN_MS, undefined, { signal: answered.signal }).then(
            () => {
              throw new Error("The event did not arrive and get saved in time");
            },
          ),
        ]);
        return saved ? new Response("Received") : notFound();
      } catch (error) {
        console.error("An event was not saved:", error);
        return new Response("The event could not be saved. Send it again.", {
          status: 503,
        });
      } finally {
        answered.abort();
      }
    },
    close: async () => {
      await boss.stop();
      await prisma.$disconnect();
      await pool.end();
    },
  };
}

function notFound() {
  return new Response("There is no such receiving URL.", { status: 404 });
}
