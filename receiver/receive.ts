import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { attachDatabasePool, waitUntil } from "@vercel/functions";
import { createPrisma, openPool, schemasOf } from "database/client";
import { searchable } from "database/event-text";
import { isNeverStored, TEST_BATCH_HEADER } from "database/host-headers";
import { saveRepository } from "database/merge";
import { openQueue } from "database/open-queue";
import { DELIVERY_QUEUE, type DeliveryJob } from "database/queue";
import { rules } from "database/rules";
import { escapeIdentifier } from "pg";
import { fromPrisma } from "pg-boss";
import { readEvent, readRepository } from "./read-event.ts";

const REACH_POSTGRES_WITHIN_MS = 3_000;
const TRY_POSTGRES_AGAIN_AFTER_MS = 250;
// Shopify counts an answer after 5 seconds as a failure.
const ANSWER_WITHIN_MS = 4_500;
// Earlier than the answer, so that a commit sent at the last moment normally lands before the sender is told 503.
const COMMIT_WITHIN_MS = 4_000;
// The database refuses to look for an ID that is not one, and the event would not be saved.
const UUID = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;
// In characters. The index of the search is written inside the save, and a longer text could make that too slow.
export const LONGEST_FILED_AT_ONCE = 64 * 1024;
// A query config, so that only this query gets the short limit.
const PING = { text: "select 1", query_timeout: 1_000 };

export function createReceiver(connectionString: string) {
  const limits = {
    connectionTimeoutMillis: REACH_POSTGRES_WITHIN_MS,
    query_timeout: REACH_POSTGRES_WITHIN_MS,
  };
  const pool = openPool(connectionString, limits);
  // pg-boss may look a queue up while each connection of the other pool is held by a save that waits for the answer.
  const queuePool = openPool(connectionString, { ...limits, max: 1 });
  attachDatabasePool(pool);
  attachDatabasePool(queuePool);
  const schemas = schemasOf(connectionString);
  const prisma = createPrisma(pool, schemas.tables);
  // Prisma names the schema in its own queries, and not in the ones we write.
  const routeTable = `${escapeIdentifier(schemas.tables)}."Route"`;
  const boss = openQueue(queuePool, schemas.queue);

  // A connection can go silent without closing. When one has, the other idle ones probably have too.
  async function dropDeadConnections() {
    try {
      await pool.query(PING);
    } catch (error) {
      while (pool.idleCount > 0) (await pool.connect()).release(true);
      throw error;
    }
  }

  // Asks again until Postgres answers or the time is up. Nothing is written here, so asking again is safe.
  async function findSender(token: string) {
    const giveUpAt = Date.now() + REACH_POSTGRES_WITHIN_MS;
    for (;;) {
      try {
        await dropDeadConnections();
        const sender = await prisma.sender.findUnique({ where: { token } });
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
    answered: AbortSignal,
  ) {
    const { headers } = request;
    const body = await readBody(request.body, answered);
    if (!body) return tooLarge();
    const sender = await findSender(token);
    if (sender?.kind !== kind) return notFound();
    const fields = readEvent(sender.kind, headers, body);
    const repository = sender.kind === "github" ? readRepository(fields) : null;
    const contentType = headers.get("Content-Type");
    const text = searchable(sender.kind, contentType, body);

    await prisma.$transaction(
      async (tx) => {
        const named = headers.get(TEST_BATCH_HEADER) ?? "";
        const testBatch = UUID.test(named)
          ? await tx.testBatch.findUnique({
              where: { id: named, accountId: sender.accountId },
              select: { id: true },
            })
          : null;
        const event = await tx.event.create({
          data: {
            accountId: sender.accountId,
            senderId: sender.id,
            receivedAt,
            body,
            headers: [...headers].filter(([name]) => !isNeverStored(name)),
            ...fields,
            bodyText: text,
            isTextReady: true,
            isTextFiled: !text || text.length <= LONGEST_FILED_AT_ONCE,
            testBatchId: testBatch?.id,
          },
          select: { id: true },
        });
        if (repository)
          await saveRepository(
            tx,
            { id: event.id, accountId: sender.accountId, receivedAt },
            repository,
          );
        // Turning a route off waits for this lock, or this one for it, so none of its events is left waiting.
        const routes = await tx.$queryRawUnsafe<
          { id: string; appId: string }[]
        >(
          `select id, "appId" from ${routeTable} where "senderId" = $1::uuid and "isOn" order by "appId" for key share`,
          sender.id,
        );
        const deliveries = await tx.delivery.createManyAndReturn({
          data: routes.map((route) => ({
            eventId: event.id,
            routeId: route.id,
            appId: route.appId,
            receivedAt,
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
        // The sender is about to be told 503 and will send this event again. A commit that then takes longer than
        // the time left can still save it twice.
        if (Date.now() > receivedAt.getTime() + COMMIT_WITHIN_MS)
          throw new Error("Saving took too long");
      },
      { maxWait: ANSWER_WITHIN_MS, timeout: ANSWER_WITHIN_MS },
    );
    return new Response("Received");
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
      // Only our worker sends this header. Such an event saved again would go round for ever.
      if (request.headers.has("Catchup-Event-Id")) {
        return new Response(
          "Catchup sent this event itself. Set the app's URL to your own app.",
          { status: 508 },
        );
      }
      const [, kind, token, ...rest] = new URL(request.url).pathname.split("/");
      if (!kind || !token || rest.length > 0) return notFound();
      if (
        Number(request.headers.get("Content-Length")) > rules.largestEventBytes
      )
        return tooLarge();

      const answered = new AbortController();
      const saving = save(kind, token, request, receivedAt, answered.signal);
      // After a 503 the save may still have to be undone, and Vercel may stop the function once it has answered.
      waitUntil(saving.catch(() => undefined));
      try {
        return await Promise.race([
          saving,
          sleep(ANSWER_WITHIN_MS, undefined, { signal: answered.signal }).then(
            () => {
              throw new Error("The event did not arrive and get saved in time");
            },
          ),
        ]);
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
      await Promise.all([pool.end(), queuePool.end()]);
    },
  };
}

/** The bytes of the body, or null as soon as more than the limit has arrived. */
async function readBody(
  body: ReadableStream<Uint8Array> | null,
  answered: AbortSignal,
) {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  // Cancelling the rest would close the connection. Once let go, the server can throw it away.
  answered.addEventListener("abort", () => {
    reader.releaseLock();
  });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new Uint8Array(Buffer.concat(chunks));
    bytes += value.byteLength;
    if (bytes > rules.largestEventBytes) return null;
    chunks.push(value);
  }
}

function tooLarge() {
  const limit = String(rules.largestEventBytes / 1_000_000);
  return new Response(
    `This event is larger than ${limit} MB and was not saved.`,
    { status: 413 },
  );
}

function notFound() {
  return new Response("There is no such receiving URL.", { status: 404 });
}
