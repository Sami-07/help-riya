import { randomUUID } from "node:crypto";
import { addApp, addSender, createAccount } from "database/account";
import { createPrisma, type SenderKind } from "database/client";
import { findApp } from "database/app";
import { findEvent } from "database/event";
import type { rules } from "database/rules";
import pg from "pg";
import { createReceiver } from "receiver/receive";
import { serve } from "receiver/serve";
import { afterAll, afterEach, beforeAll, beforeEach, expect } from "vitest";
import { checkNothingDisagrees } from "./check-nothing-disagrees.ts";
import { createOwnDatabase } from "./own-database.ts";
import { playApps } from "./play-apps.ts";
import { startWorker } from "./start-worker.ts";

// What every test of the event's path needs. Each test file that imports this gets its own database.
export const databaseUrl = await createOwnDatabase();
export const pool = new pg.Pool({ connectionString: databaseUrl });
export const prisma = createPrisma(pool);
const receiver = createReceiver(databaseUrl);
let served: Awaited<ReturnType<typeof serve>>;
export let apps: Awaited<ReturnType<typeof playApps>>;
export let worker: Awaited<ReturnType<typeof startWorker>> | undefined;

beforeAll(async () => {
  served = await serve(receiver.fetch);
});

beforeEach(async () => {
  apps = await playApps();
});

afterEach(async () => {
  await worker?.stop();
  worker = undefined;
  try {
    await checkNothingDisagrees(prisma, pool, apps);
  } finally {
    await apps.close();
    await pool.query('truncate "Account" cascade; delete from pgboss.job');
  }
});

afterAll(async () => {
  await served.close();
  await receiver.close();
  await prisma.$disconnect();
  await pool.end();
});

/** An account with one sender whose events go to each of the given URLs. */
export async function sendTo(urls: string[], kind: SenderKind = "stripe") {
  const account = await createAccount(prisma, {
    clerkUserId: `user_${randomUUID()}`,
    email: "riya@shop.in",
    hasRealInbox: true,
  });
  const sender = await addSender(prisma, {
    accountId: account.id,
    kind,
    name: "A sender",
  });
  for (const url of urls)
    await addApp(prisma, { accountId: account.id, name: "An app", url });

  const post = async (
    body: string | Uint8Array<ArrayBuffer> = "{}",
    headers: Record<string, string> = {},
  ) => {
    const reply = await fetch(`${served.url}/${kind}/${sender.token}`, {
      method: "POST",
      body,
      headers,
    });
    expect(reply.status).toBe(200);
  };
  const events = async () => {
    const saved = await prisma.event.findMany({
      where: { accountId: account.id },
      orderBy: { id: "asc" },
      select: { id: true },
    });
    return Promise.all(
      saved.map(async ({ id }) => {
        const event = await findEvent(prisma, account.id, id);
        if (!event) throw new Error("The event is gone");
        return event;
      }),
    );
  };
  return {
    accountId: account.id,
    post,
    events,
    /** The route to the app with this URL, as the app's page will show it. */
    routeTo: async (url: string) => {
      const { id } = await prisma.app.findFirstOrThrow({
        where: { accountId: account.id, url },
      });
      const [route] = (await findApp(prisma, account.id, id))?.routes ?? [];
      if (!route) throw new Error("There is no route");
      return route;
    },
    /** The only delivery of the only event. */
    onlyDelivery: async () => {
      const [event] = await events();
      const [delivery] = event?.deliveries ?? [];
      if (!event || !delivery) throw new Error("There is no delivery");
      return { event, delivery };
    },
    /** Waits until no delivery of the account is Waiting. */
    finished: (timeout?: number) =>
      until(async () => {
        const waiting = await prisma.delivery.count({
          where: { event: { accountId: account.id }, state: "waiting" },
        });
        return waiting === 0;
      }, timeout),
  };
}

export async function runWorker(
  changedRules: Partial<typeof rules> = {},
  url = databaseUrl,
) {
  worker = await startWorker(url, changedRules);
  return worker;
}

export const until = (
  isTrue: () => boolean | Promise<boolean>,
  timeout = 12_000,
) => expect.poll(isTrue, { timeout, interval: 50 }).toBe(true);

export const openJobs = async () => {
  const { rows } = await pool.query<{ id: string }>(
    "select id from pgboss.job where state < 'completed'",
  );
  return rows;
};
