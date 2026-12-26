import { randomUUID } from "node:crypto";
import { addApp, addSender, createAccount } from "database/account";
import { createPrisma, type SenderKind } from "database/client";
import { findApp } from "database/app";
import { findEvent } from "database/event";
import { findMessages } from "database/message";
import { findOutage, findOutages } from "database/outage";
import type { rules } from "database/rules";
import pg from "pg";
import { createReceiver } from "receiver/receive";
import { serve } from "receiver/serve";
import { afterAll, afterEach, beforeAll, beforeEach, expect } from "vitest";
import {
  checkMessagesAgree,
  checkNothingDisagrees,
} from "./check-nothing-disagrees.ts";
import { createOwnDatabase } from "./own-database.ts";
import { playApps } from "./play-apps.ts";
import { playResend } from "./play-resend.ts";
import { startWorker } from "./start-worker.ts";

// What every test of the event's path needs. Each test file that imports this gets its own database.
export const databaseUrl = await createOwnDatabase();
export const pool = new pg.Pool({ connectionString: databaseUrl });
export const prisma = createPrisma(pool);
export const receiver = createReceiver(databaseUrl);
export let served: Awaited<ReturnType<typeof serve>>;
export let apps: Awaited<ReturnType<typeof playApps>>;
export let resend: Awaited<ReturnType<typeof playResend>>;
export let worker: Awaited<ReturnType<typeof startWorker>> | undefined;

beforeAll(async () => {
  served = await serve(receiver.fetch);
  // One server for the whole file: the code that asks it reads the address only once, and a port that is given back between two tests can be taken.
  resend = await playResend();
  // Nothing is ever deleted from our tables. A delete fails here, in every test.
  await pool.query(`
    create function refuse_delete() returns trigger language plpgsql as $$ begin raise 'a row was deleted'; end $$;
    ${[
      "Account",
      "Sender",
      "App",
      "OwnerPause",
      "OwnerRestart",
      "Route",
      "Event",
      "Delivery",
      "Try",
      "Outage",
      "EarlierRun",
      "Message",
      "RoutePause",
      "RouteOff",
      "TestBatch",
      "Repository",
      "Merge",
    ]
      .map(
        (table) =>
          `create trigger refuse_delete before delete on "${table}" for each row execute function refuse_delete();`,
      )
      .join("\n")}`);
});

beforeEach(async () => {
  apps = await playApps();
});

afterEach(async () => {
  await worker?.stop();
  worker = undefined;
  try {
    await checkNothingDisagrees(prisma, pool, apps);
    await checkMessagesAgree(prisma, resend);
  } finally {
    await apps.close();
    resend.reset();
    await pool.query('truncate "Account" cascade; delete from pgboss.job');
  }
});

afterAll(async () => {
  await served.close();
  await resend.close();
  await receiver.close();
  await prisma.$disconnect();
  await pool.end();
});

// Postgres times the gaps. On Docker for Windows its clock runs fast and jumps back by up to 900 ms every 29 seconds.
export const CLOCK_SLACK_MS = 1_000;

/**
 * Shows the pace of a few jobs. One of them may be late by a jump of that clock, and another by up to 5 seconds,
 * when pg-boss missed the signal and its backup look finds the job.
 */
export const secondShortest = (waits: number[]) =>
  waits.toSorted((one, other) => one - other)[1];

const NAMES = {
  stripe: "Stripe",
  shopify: "Shopify",
  github: "GitHub",
  other: "Loyalty points",
};

/** The name of an account's app, counted from 0 in the order in which `sendTo` adds them. */
export const nameOfApp = (index: number) =>
  index === 0 ? "Orders app" : `Orders app ${String(index + 1)}`;

/** An account with one sender whose events go to each of the given URLs. */
export async function sendTo(
  urls: string[],
  kind: SenderKind = "stripe",
  hasRealInbox = true,
) {
  const account = await createAccount(prisma, {
    clerkUserId: `user_${randomUUID()}`,
    email: "riya@shop.in",
    hasRealInbox,
  });
  const addPoster = async (kind: SenderKind) => {
    const { token } = await addSender(prisma, {
      accountId: account.id,
      kind,
      name: NAMES[kind],
    });
    return async (
      body: string | Uint8Array<ArrayBuffer> | ReadableStream = "{}",
      headers: Record<string, string> = {},
    ) => {
      const reply = await fetch(`${served.url}/${kind}/${token}`, {
        method: "POST",
        body,
        // Needed for a stream.
        duplex: "half",
        headers,
      });
      expect(reply.status).toBe(200);
    };
  };
  const post = await addPoster(kind);
  for (const [index, url] of urls.entries())
    await addApp(prisma, {
      accountId: account.id,
      name: nameOfApp(index),
      url,
    });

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
  const appAt = (url: string) =>
    prisma.app.findFirstOrThrow({ where: { accountId: account.id, url } });
  /** The routes to the app with this URL, as the app's page will show them. */
  const routesTo = async (url: string) =>
    (await findApp(prisma, account.id, (await appAt(url)).id))?.routes ?? [];
  return {
    accountId: account.id,
    post,
    events,
    /** The outages of the app with this URL, each as its panel will show it. */
    outagesOf: async (url: string) => {
      const { id: appId } = await appAt(url);
      const found = await findOutages(prisma, account.id);
      const last24Hours = await Promise.all(
        found
          .filter(({ app }) => app.id === appId)
          .map(async ({ id }) => {
            const outage = await findOutage(prisma, account.id, id);
            if (!outage) throw new Error("The outage is gone");
            return outage;
          }),
      );
      const open = last24Hours.find(({ endedAt }) => endedAt === null) ?? null;
      return { open, last24Hours };
    },
    /** The account's messages, the newest first, as the Messages page will show them. */
    messages: async () => (await findMessages(prisma, account.id)).messages,
    /** Adds a second sender, which goes to the same apps, and returns what posts its events. */
    addPoster,
    routesTo,
    /** The only route to the app with this URL. */
    routeTo: async (url: string) => {
      const [route] = await routesTo(url);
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
  worker = await startWorker(url, changedRules, resend.url);
  return worker;
}

export const until = (
  isTrue: () => boolean | Promise<boolean>,
  timeout = 12_000,
) => expect.poll(isTrue, { timeout, interval: 50 }).toBe(true);

export const openJobs = async () => {
  const { rows } = await pool.query<{ id: string }>(
    "select id from pgboss.job where name = 'deliveries' and state < 'completed'",
  );
  return rows;
};
