import { randomUUID } from "node:crypto";
import {
  addApp,
  addSender,
  findSendersAndApps,
  openAccount,
  receivingUrl,
  renameSender,
  saveTimeZone,
} from "database/account";
import { createPrisma, type SenderKind } from "database/client";
import { updateApp } from "database/controls";
import { demoAddresses } from "database/demo-logins";
import { findEvent } from "database/event";
import pg from "pg";
import { createReceiver } from "receiver/receive";
import { serve } from "receiver/serve";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createOwnDatabase } from "./own-database.ts";
import { playApps } from "./play-apps.ts";
import { startWorker } from "./start-worker.ts";

const databaseUrl = await createOwnDatabase();
const pool = new pg.Pool({ connectionString: databaseUrl });
const prisma = createPrisma(pool);
const receiver = createReceiver(databaseUrl);
let served: Awaited<ReturnType<typeof serve>>;
let apps: Awaited<ReturnType<typeof playApps>>;
let worker: Awaited<ReturnType<typeof startWorker>>;

beforeAll(async () => {
  served = await serve(receiver.fetch);
  apps = await playApps();
  worker = await startWorker(databaseUrl);
});

afterAll(async () => {
  await worker.stop();
  await apps.close();
  await served.close();
  await receiver.close();
  await prisma.$disconnect();
  await pool.end();
});

const signIn = (clerkUserId = `user_${randomUUID()}`, email = "riya@shop.in") =>
  openAccount(prisma, clerkUserId, () => Promise.resolve(email));

test("the first sign-in makes the account, and later ones open the same one", async () => {
  const first = await signIn("user_riya", "riya@shop.in");
  expect(first).toMatchObject({
    clerkUserId: "user_riya",
    email: "riya@shop.in",
    hasRealInbox: true,
  });
  const again = await openAccount(prisma, "user_riya", () =>
    Promise.reject(new Error("The email is only read for a new account")),
  );
  expect(again).toEqual(first);
});

test("a login with a test address of Clerk has no real inbox", async () => {
  expect(await signIn("user_test", "riya+clerk_test@shop.in")).toMatchObject({
    hasRealInbox: false,
  });
});

test("a ready-made login starts empty and has no real inbox", async () => {
  expect(demoAddresses).toHaveLength(10);
  for (const email of demoAddresses) {
    const account = await signIn(undefined, email);
    expect(account).toMatchObject({ email, hasRealInbox: false });
    expect(await findSendersAndApps(prisma, account.id)).toEqual({
      senders: [],
      apps: [],
    });
  }
  expect(await signIn(undefined, "sami@trycatchup.cloud")).toMatchObject({
    hasRealInbox: true,
  });
});

test("pages that a new login opens at the same moment all get one account", async () => {
  for (let round = 0; round < 10; round++) {
    const clerkUserId = `user_${randomUUID()}`;
    const opened = await Promise.all(
      Array.from({ length: 4 }, () => signIn(clerkUserId)),
    );
    expect(new Set(opened.map((account) => account.id)).size).toBe(1);
  }
});

test("the account keeps the browser's time zone, and no other account changes", async () => {
  const riya = await signIn();
  const other = await signIn();
  await saveTimeZone(prisma, riya.id, "Asia/Kolkata");
  expect(await signIn(riya.clerkUserId)).toMatchObject({
    timeZone: "Asia/Kolkata",
  });
  expect(await signIn(other.clerkUserId)).toMatchObject({ timeZone: null });
});

const kinds: SenderKind[] = ["stripe", "shopify", "github", "other"];

test.each(kinds)(
  "a %s sender gets a receiving URL, and an event sent to it shows as its last event",
  async (kind) => {
    const { id: accountId } = await signIn();
    const added = await addSender(prisma, { accountId, kind, name: "PayPal" });

    const [before] = (await findSendersAndApps(prisma, accountId)).senders;
    if (!before) throw new Error("The sender is not in the list");
    expect(before).toMatchObject({
      id: added.id,
      name: "PayPal",
      lastEventAt: null,
    });
    const url = receivingUrl(served.url, before);
    expect(url).toMatch(new RegExp(`^${served.url}/${kind}/[A-Za-z0-9]{24}$`));

    const sentAt = Date.now();
    const reply = await fetch(url, { method: "POST", body: "{}" });
    expect(reply.status).toBe(200);
    const [after] = (await findSendersAndApps(prisma, accountId)).senders;
    const lastEventAt = after?.lastEventAt?.getTime() ?? 0;
    expect(lastEventAt).toBeGreaterThanOrEqual(sentAt);
    expect(lastEventAt).toBeLessThanOrEqual(Date.now());
  },
);

test("two Stripe senders have two receiving URLs, and an event shows under its own", async () => {
  const { id: accountId } = await signIn();
  for (const name of ["Stripe", "Stripe, second shop"])
    await addSender(prisma, { accountId, kind: "stripe", name });
  const [first, second] = (await findSendersAndApps(prisma, accountId)).senders;
  if (!first || !second) throw new Error("A sender is missing");
  expect(receivingUrl(served.url, first)).not.toBe(
    receivingUrl(served.url, second),
  );

  await fetch(receivingUrl(served.url, second), { method: "POST", body: "{}" });
  const { senders } = await findSendersAndApps(prisma, accountId);
  expect(senders.map((sender) => sender.lastEventAt !== null)).toEqual([
    false,
    true,
  ]);
});

/** An account with a Stripe sender. `send` posts an event to it and gives the event's saved state once it is done. */
async function accountWithStripe() {
  const { id: accountId } = await signIn();
  const stripe = await addSender(prisma, {
    accountId,
    kind: "stripe",
    name: "Stripe",
  });
  const events = async () => {
    const saved = await prisma.event.findMany({
      where: { accountId },
      orderBy: { id: "asc" },
      select: { id: true },
    });
    return Promise.all(saved.map(({ id }) => findEvent(prisma, accountId, id)));
  };
  return {
    accountId,
    stripe,
    events,
    send: async (sender = stripe) => {
      const reply = await fetch(receivingUrl(served.url, sender), {
        method: "POST",
        body: "{}",
      });
      expect(reply.status).toBe(200);
    },
    delivered: () =>
      expect
        .poll(
          async () =>
            (await events())
              .flatMap((event) => event?.deliveries ?? [])
              .every((delivery) => delivery.state === "delivered"),
          { timeout: 10_000 },
        )
        .toBe(true),
  };
}

test("an app gets the events of the senders left ticked and none of an unticked one", async () => {
  const { accountId, stripe, send, delivered } = await accountWithStripe();
  const github = await addSender(prisma, {
    accountId,
    kind: "github",
    name: "GitHub",
  });
  const orders = apps.add();
  await addApp(prisma, { accountId, name: "Orders app", url: orders.url }, [
    github.id,
  ]);
  await send(github);
  await send(stripe);
  await delivered();
  expect(orders.requests).toHaveLength(1);
  const { senders } = await findSendersAndApps(prisma, accountId);
  expect(senders.every((sender) => sender.lastEventAt)).toBe(true);
});

test("a new sender goes to the apps left ticked and not to an unticked one", async () => {
  const { accountId, send, delivered } = await accountWithStripe();
  const [orders, analytics] = [apps.add(), apps.add()];
  await addApp(prisma, { accountId, name: "Orders app", url: orders.url });
  const unticked = await addApp(prisma, {
    accountId,
    name: "Analytics app",
    url: analytics.url,
  });
  const shopify = await addSender(
    prisma,
    { accountId, kind: "shopify", name: "Shopify" },
    [unticked.id],
  );
  await send(shopify);
  await delivered();
  expect(orders.requests).toHaveLength(1);
  expect(analytics.requests).toHaveLength(0);
});

test("an app whose URL is one of our own receiving URLs gets a failed try, and the event does not go round", async () => {
  const { accountId, stripe, events, send } = await accountWithStripe();
  await addApp(prisma, {
    accountId,
    name: "Orders app",
    url: receivingUrl(served.url, stripe),
  });
  await send();
  const tries = async () =>
    (await events()).flatMap((event) =>
      (event?.deliveries ?? []).flatMap((delivery) => delivery.tries),
    );
  await expect
    .poll(async () => (await tries()).some((one) => one.finishedAt), {
      timeout: 10_000,
    })
    .toBe(true);
  expect(await tries()).toMatchObject([{ outcome: "failure", replyCode: 508 }]);
  expect(await events()).toHaveLength(1);
});

test("a sender and an app are renamed and the app's URL changed, and the earlier events stay", async () => {
  const { accountId, stripe, events, send, delivered } =
    await accountWithStripe();
  const [oldServer, newServer] = [apps.add(), apps.add()];
  const app = await addApp(prisma, {
    accountId,
    name: "Orders",
    url: oldServer.url,
  });
  await send();
  await delivered();

  await renameSender(prisma, accountId, stripe.id, "Stripe India");
  await updateApp(prisma, accountId, app.id, {
    name: "Orders app",
    url: newServer.url,
  });
  expect(await findSendersAndApps(prisma, accountId)).toMatchObject({
    senders: [{ name: "Stripe India", token: stripe.token }],
    apps: [{ name: "Orders app", url: newServer.url }],
  });

  await send();
  await delivered();
  expect(oldServer.requests).toHaveLength(1);
  expect(newServer.requests).toHaveLength(1);
  expect(await events()).toMatchObject([
    { deliveries: [{ app: { name: "Orders app" }, state: "delivered" }] },
    { deliveries: [{ app: { name: "Orders app" }, state: "delivered" }] },
  ]);
});

test("an account reads and changes nothing that belongs to another", async () => {
  const a = await signIn();
  const b = await accountWithStripe();
  const server = apps.add();
  const app = await addApp(prisma, {
    accountId: b.accountId,
    name: "B's app",
    url: server.url,
  });
  await b.send();
  await b.delivered();
  const [event] = await b.events();
  if (!event) throw new Error("The event was not saved");
  const ofB = await findSendersAndApps(prisma, b.accountId);

  expect(await findSendersAndApps(prisma, a.id)).toEqual({
    senders: [],
    apps: [],
  });
  expect(await findEvent(prisma, a.id, event.id)).toBeNull();
  await expect(
    renameSender(prisma, a.id, b.stripe.id, "Taken"),
  ).rejects.toThrow();
  await expect(
    updateApp(prisma, a.id, app.id, { name: "Taken", url: server.url }),
  ).rejects.toThrow();
  await addSender(prisma, { accountId: a.id, kind: "github", name: "GitHub" });
  await addApp(prisma, { accountId: a.id, name: "A's app", url: server.url });

  expect(await findSendersAndApps(prisma, b.accountId)).toEqual(ofB);
  await b.send();
  await b.delivered();
  const deliveries = (await b.events()).map(
    (saved) => saved?.deliveries.length,
  );
  expect(deliveries).toEqual([1, 1]);
});
