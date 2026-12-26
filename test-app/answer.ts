import { setTimeout as sleep } from "node:timers/promises";
import { attachDatabasePool } from "@vercel/functions";
import { createPrisma, openPool, schemasOf } from "database/client";
import { rules } from "database/rules";
import { findEndOfWait, switchNow } from "database/test-app";

const REACH_POSTGRES_WITHIN_MS = 3_000;

export function createTestApp(connectionString: string) {
  const pool = openPool(connectionString, {
    connectionTimeoutMillis: REACH_POSTGRES_WITHIN_MS,
    query_timeout: REACH_POSTGRES_WITHIN_MS,
  });
  attachDatabasePool(pool);
  const prisma = createPrisma(pool, schemasOf(connectionString).tables);

  return {
    fetch: async (request: Request) => {
      if (request.method !== "POST") {
        return new Response("This URL only accepts events.", {
          status: 405,
          headers: { Allow: "POST" },
        });
      }
      const [, token = "", ...rest] = new URL(request.url).pathname.split("/");
      const app =
        rest.length === 0
          ? await prisma.app.findUnique({
              where: { testAppToken: token },
              select: {
                id: true,
                testAppSwitch: true,
                testAppWaitSeconds: true,
                testAppRefusesUntil: true,
              },
            })
          : null;
      if (!app)
        return new Response("There is no such test app.", { status: 404 });

      const eventId = await readEventId(request);
      if (!eventId)
        return new Response("The request has no event ID.", { status: 400 });

      const now = new Date();
      await prisma.testAppReceipt.upsert({
        where: { appId_eventId: { appId: app.id, eventId } },
        create: { appId: app.id, eventId, firstAt: now, lastAt: now },
        update: { timesReceived: { increment: 1 }, lastAt: now },
      });

      switch (switchNow(app)) {
        case "failing":
          return new Response("This test app is switched to Failing.", {
            status: 500,
          });
        case "rate_limited": {
          const end = await findEndOfWait(prisma, app);
          const secondsLeft = Math.ceil((end.getTime() - Date.now()) / 1000);
          return new Response("This test app is switched to Rate limited.", {
            status: 429,
            headers: {
              "Retry-After": String(Math.max(1, secondsLeft)),
            },
          });
        }
        case "slow":
          await sleep(rules.testAppSlowSeconds * 1000);
          break;
        case "too_slow":
          await sleep(rules.testAppTooSlowSeconds * 1000);
          break;
      }
      return new Response("OK");
    },
    close: async () => {
      await prisma.$disconnect();
      await pool.end();
    },
  };
}

/** The sender's own ID, as an app's developer would read it, or ours when the event has none. */
async function readEventId(request: Request) {
  const { headers } = request;
  return (
    headers.get("X-Shopify-Webhook-Id") ||
    headers.get("X-GitHub-Delivery") ||
    readStripeId(await request.text()) ||
    headers.get("Catchup-Event-Id")
  );
}

// Other senders have an `id` in the body too, for example the order's. Only an event of Stripe has one like this.
function readStripeId(body: string) {
  try {
    const json: unknown = JSON.parse(body);
    if (typeof json !== "object" || json === null || !("id" in json))
      return null;
    return typeof json.id === "string" && /^evt_[!-~]+$/.test(json.id)
      ? json.id
      : null;
  } catch {
    return null;
  }
}
