import { setTimeout as sleep } from "node:timers/promises";
import { findSendersAndApps } from "database/account";
import type { createPrisma } from "database/client";
import { findEvents } from "database/events";
import type { ReactNode } from "react";
import { expect, test, vi } from "vitest";
import {
  databaseUrl,
  pool,
  prisma as testPrisma,
  sendTo,
  until,
} from "./event-path.ts";

const login = vi.hoisted(() => ({ userId: "" }));

// Clerk signs in only with its own servers. Everything after the sign-in is real, with the dashboard's own connections.
vi.mock(
  "../dashboard/node_modules/@clerk/nextjs/dist/esm/server/index.js",
  () => ({
    auth: { protect: () => Promise.resolve({ userId: login.userId }) },
    currentUser: () => Promise.resolve(null),
  }),
);
// Next renews its pages only inside a request of its own.
vi.mock("../dashboard/node_modules/next/cache.js", () => ({
  revalidatePath: vi.fn(),
}));

vi.stubEnv("DATABASE_URL", databaseUrl);
vi.stubEnv("RECEIVER_URL", "https://receiver.example");
// Not plain imports: the dashboard reads the settings above when it is loaded.
const { prisma, getSendersAndApps } = await vi.importActual<{
  prisma: ReturnType<typeof createPrisma>;
  getSendersAndApps: () => ReturnType<typeof findSendersAndApps>;
}>("../dashboard/lib/account.ts");
const { addApp } = await vi.importActual<{
  addApp: (form: FormData) => Promise<unknown>;
}>("../dashboard/lib/actions.ts");
const { default: EventsPage } = await vi.importActual<{
  default: (props: {
    searchParams: Promise<Record<string, string>>;
  }) => Promise<ReactNode>;
}>("../dashboard/app/(dashboard)/events/page.tsx");
const { renderToReadableStream } = await vi.importActual<{
  renderToReadableStream: (page: ReactNode) => Promise<ReadableStream>;
}>("../dashboard/node_modules/react-dom/server.js");

async function signIn(accountId: string) {
  const { clerkUserId } = await testPrisma.account.findUniqueOrThrow({
    where: { id: accountId },
  });
  login.userId = clerkUserId;
}

/** Presses "Add app". When it is saved, the page of the new app opens. */
async function pressAddApp(name: string) {
  const form = new FormData();
  form.set("kind", "own_url");
  form.set("name", name);
  form.set("url", "https://orders.shop.in/");
  await expect(addApp(form)).rejects.toThrow("NEXT_REDIRECT");
}

const namesOfApps = async (accountId: string) =>
  (await findSendersAndApps(testPrisma, accountId)).apps.map(
    ({ name }) => name,
  );

/** Takes a lock and gives back what lets go of it. */
async function hold(lock: string, values: string[] = []) {
  const client = await pool.connect();
  await client.query("begin");
  await client.query(lock, values);
  return async () => {
    await client.query("rollback");
    client.release();
  };
}

/** Whoever reads events has to wait for this one. */
const holdEvents = () => hold('lock table "Event" in access exclusive mode');

const waitingInPostgres = async () => {
  const { rowCount } = await pool.query(
    `select from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
  );
  return rowCount ?? 0;
};

test("however many pages one copy of the dashboard reads at once, it takes 4 connections for them, and none is lost", async () => {
  const { accountId, post } = await sendTo([]);
  await post();
  const letGo = await holdEvents();
  const answers = Promise.allSettled(
    Array.from({ length: 10 }, () => findEvents(prisma, accountId, {}, 50)),
  );
  try {
    await until(async () => (await waitingInPostgres()) >= 4);
    await sleep(1_000);
    expect(await waitingInPostgres()).toBe(4);
  } finally {
    await letGo();
    await answers;
  }
  for (const answer of await answers)
    expect(answer).toMatchObject({ status: "fulfilled", value: { count: 1 } });
});

test("a new app is saved while slow pages take every connection that pages have", async () => {
  const { accountId } = await sendTo([]);
  await signIn(accountId);
  const letGo = await holdEvents();
  const answers = Promise.allSettled(
    Array.from({ length: 10 }, () => findEvents(prisma, accountId, {}, 50)),
  );
  try {
    await until(async () => (await waitingInPostgres()) >= 4);
    await pressAddApp("Orders app");
  } finally {
    await letGo();
    await answers;
  }
  expect(await namesOfApps(accountId)).toEqual(["Orders app"]);
}, 20_000);

test("five new apps at once are all saved when the account is busy for 3 seconds", async () => {
  const { accountId } = await sendTo([]);
  await signIn(accountId);
  const letGo = await hold(
    'select from "Account" where id = $1::uuid for update',
    [accountId],
  );
  const names = [1, 2, 3, 4, 5].map((number) => `App ${String(number)}`);
  const saves = Promise.allSettled(names.map(pressAddApp));
  await sleep(3_000);
  await letGo();
  for (const save of await saves)
    expect(save).toMatchObject({ status: "fulfilled" });
  expect((await namesOfApps(accountId)).toSorted()).toEqual(names);
}, 20_000);

test("a page is read although saves of another owner hold both connections that saves have", async () => {
  const busy = await sendTo([]);
  const other = await sendTo([]);
  await signIn(busy.accountId);
  const letGo = await hold(
    'select from "Account" where id = $1::uuid for update',
    [busy.accountId],
  );
  const saves = Promise.allSettled(["App 1", "App 2"].map(pressAddApp));
  try {
    await until(async () => (await waitingInPostgres()) >= 2);
    await signIn(other.accountId);
    expect(await getSendersAndApps()).toMatchObject({
      senders: [{ name: "Stripe" }],
    });
  } finally {
    await letGo();
    await saves;
  }
}, 20_000);

// As many as an app with five senders asks at once, four for each. The last of them waits for four rounds.
test("the last of 20 queries of 3 seconds each is answered, with 4 connections", async () => {
  const { accountId, post } = await sendTo([]);
  await post();
  const before = Promise.allSettled(
    Array.from({ length: 16 }, () => prisma.$executeRaw`select pg_sleep(3)`),
  );
  const [page] = await Promise.allSettled([
    findEvents(prisma, accountId, {}, 50),
  ]);
  for (const answer of await before)
    expect(answer).toMatchObject({ status: "fulfilled" });
  expect(page).toMatchObject({ status: "fulfilled", value: { count: 1 } });
}, 25_000);

test("a search has its 8 seconds although its page waited 9 for a connection first", async () => {
  const { accountId, post } = await sendTo([]);
  await signIn(accountId);
  await post('{"type":"charge.failed","email":"asha@example.com"}');
  const before = Promise.all(
    Array.from({ length: 12 }, () => prisma.$executeRaw`select pg_sleep(3)`),
  );
  const searchParams = Promise.resolve({ search: "asha@example.com" });
  const page = await renderToReadableStream(await EventsPage({ searchParams }));
  const shown = await new Response(page).text();
  await before;
  expect(shown).not.toContain("Too many searches are running");
  expect(shown).toContain("charge.failed");
}, 30_000);
