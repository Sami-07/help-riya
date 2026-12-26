import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  addApp,
  addSender,
  addTestApp,
  createAccount,
  findSendersAndApps,
  renameSender,
  setUpTest,
} from "database/account";
import { createPrisma } from "database/client";
import { updateApp } from "database/controls";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { databaseUrl, pool, prisma, until } from "./event-path.ts";
import { openGate } from "./gate.ts";
import { createOwnDatabase } from "./own-database.ts";

const login = vi.hoisted(() => ({ accountId: "" }));

// Clerk signs in only with its own servers. Everything after the sign-in is real.
vi.mock("../dashboard/lib/account.ts", async () => {
  const { pool, prisma } = await import("./event-path.ts");
  const { openQueue } = await import("database/open-queue");
  return {
    savePrisma: prisma,
    queue: openQueue(pool, "pgboss"),
    getAccountToSave: () => ({ id: login.accountId }),
  };
});
// Next renews its pages only inside a request of its own.
vi.mock("../dashboard/node_modules/next/cache.js", () => ({
  revalidatePath: vi.fn(),
}));

type Problem = string | { nameProblem: string } | undefined;

// Not a plain import: the types of the dashboard are checked with its own settings, not with those of the tests.
const actions = await vi.importActual<{
  addSender: (form: FormData) => Promise<Problem>;
  addApp: (form: FormData) => Promise<Problem>;
  renameSender: (senderId: string, form: FormData) => Promise<Problem>;
  changeApp: (appId: string, form: FormData) => Promise<Problem>;
}>("../dashboard/lib/actions.ts");

const HOSTED = "https://test-app.example";
const URL_OF_APP = "https://orders.shop.in/";

vi.stubEnv("TEST_APP_URL", HOSTED);
vi.stubEnv("RECEIVER_URL", "https://receiver.example");

async function signIn(database = prisma) {
  const { id } = await createAccount(database, {
    clerkUserId: `user_${randomUUID()}`,
    email: "riya@shop.in",
    hasRealInbox: true,
  });
  login.accountId = id;
  return id;
}

/** Sends the form. What is wrong with it comes back, and "saved" when the page of the new app or sender opens. */
async function send(
  action: (form: FormData) => Promise<Problem>,
  fields: Record<string, string>,
) {
  const form = new FormData();
  for (const [field, value] of Object.entries(fields)) form.set(field, value);
  try {
    return (await action(form)) ?? "saved";
  } catch (error) {
    if (error instanceof Error && error.message === "NEXT_REDIRECT")
      return "saved";
    throw error;
  }
}

const appNamed = (name: string) => ({
  nameProblem: `You already have an app named ${name}. Choose another name.`,
});
const senderNamed = (name: string) => ({
  nameProblem: `You already have a sender named ${name}. Choose another name.`,
});

const setUpOf = (accountId: string) => findSendersAndApps(prisma, accountId);

async function namesOf(accountId: string, database = prisma) {
  const { senders, apps } = await findSendersAndApps(database, accountId);
  return {
    senders: senders.map(({ name }) => name),
    apps: apps.map(({ name }) => name),
  };
}

test.each(["Orders app", "orders APP", "  Orders app "])(
  "Add app refuses %j when there is an app named Orders app, and saves nothing",
  async (name) => {
    const accountId = await signIn();
    await addApp(prisma, { accountId, name: "Orders app", url: URL_OF_APP });
    const before = await setUpOf(accountId);
    const url = "https://analytics.shop.in/";
    for (const kind of ["own_url", "test_app"])
      expect(await send(actions.addApp, { kind, name, url })).toEqual(
        appNamed(name.trim()),
      );
    expect(await setUpOf(accountId)).toEqual(before);
  },
);

test.each(["Stripe", "STRIPE", " stripe  "])(
  "Add sender refuses %j when there is a sender named Stripe, and saves nothing",
  async (name) => {
    const accountId = await signIn();
    await addSender(prisma, { accountId, kind: "stripe", name: "Stripe" });
    const before = await setUpOf(accountId);
    for (const kind of ["stripe", "other"])
      expect(await send(actions.addSender, { kind, name })).toEqual(
        senderNamed(name.trim()),
      );
    expect(await setUpOf(accountId)).toEqual(before);
  },
);

test("the settings of an app refuse a taken name, and keep its name, URL and senders", async () => {
  const accountId = await signIn();
  const stripe = await addSender(prisma, {
    accountId,
    kind: "stripe",
    name: "Stripe",
  });
  await addApp(prisma, { accountId, name: "Orders app", url: URL_OF_APP });
  const { id } = await addApp(prisma, {
    accountId,
    name: "Analytics",
    url: URL_OF_APP,
  });
  const before = await setUpOf(accountId);
  expect(
    await send(actions.changeApp.bind(null, id), {
      name: "orders app",
      url: "https://analytics.shop.in/",
      unticked: stripe.id,
    }),
  ).toEqual(appNamed("orders app"));
  expect(await setUpOf(accountId)).toEqual(before);
  expect(await prisma.route.findMany({ where: { appId: id } })).toMatchObject([
    { isOn: true },
  ]);
});

test("the settings of a sender refuse a taken name, and keep its own", async () => {
  const accountId = await signIn();
  await addSender(prisma, { accountId, kind: "stripe", name: "Stripe" });
  const { id } = await addSender(prisma, {
    accountId,
    kind: "stripe",
    name: "Stripe India",
  });
  expect(
    await send(actions.renameSender.bind(null, id), { name: " STRIPE" }),
  ).toEqual(senderNamed("STRIPE"));
  expect((await namesOf(accountId)).senders).toEqual([
    "Stripe",
    "Stripe India",
  ]);
});

test("an app and a sender can be saved with the name they have, also in other letter case", async () => {
  const accountId = await signIn();
  const sender = await addSender(prisma, {
    accountId,
    kind: "stripe",
    name: "Stripe",
  });
  const app = await addTestApp(prisma, { accountId, name: "Shop" }, HOSTED);
  for (const name of ["Shop", "SHOP"])
    expect(await send(actions.changeApp.bind(null, app.id), { name })).toBe(
      "saved",
    );
  for (const name of ["Stripe", "stripe"])
    expect(
      await send(actions.renameSender.bind(null, sender.id), { name }),
    ).toBe("saved");
  expect(await namesOf(accountId)).toEqual({
    senders: ["stripe"],
    apps: ["SHOP"],
  });
});

test("two accounts can use the same names, and an app the name of a sender", async () => {
  for (const accountId of [await signIn(), await signIn()]) {
    login.accountId = accountId;
    expect(await send(actions.addSender, { kind: "other", name: "Shop" })).toBe(
      "saved",
    );
    expect(await send(actions.addApp, { kind: "test_app", name: "Shop" })).toBe(
      "saved",
    );
  }
});

test("of two forms with one name sent at the same moment one is saved, and the other is told that the name is taken", async () => {
  const accountId = await signIn();
  const atOnce = async (
    ...forms: [typeof actions.addApp, Record<string, string>][]
  ) =>
    (
      await Promise.all(forms.map(([action, fields]) => send(action, fields)))
    ).toSorted((one) => (one === "saved" ? -1 : 1));

  const app = { kind: "test_app", name: "Orders app" };
  expect(await atOnce([actions.addApp, app], [actions.addApp, app])).toEqual([
    "saved",
    appNamed("Orders app"),
  ]);
  const sender = { kind: "stripe", name: "Stripe" };
  expect(
    await atOnce([actions.addSender, sender], [actions.addSender, sender]),
  ).toEqual(["saved", senderNamed("Stripe")]);

  for (const name of ["One", "Two"]) {
    await addTestApp(prisma, { accountId, name }, HOSTED);
    await addSender(prisma, { accountId, kind: "other", name });
  }
  const { apps, senders } = await setUpOf(accountId);
  const name = "Shop";
  expect(
    await atOnce(
      [actions.changeApp.bind(null, apps[1]?.id ?? ""), { name }],
      [actions.changeApp.bind(null, apps[2]?.id ?? ""), { name }],
    ),
  ).toEqual(["saved", appNamed(name)]);
  expect(
    await atOnce(
      [actions.renameSender.bind(null, senders[1]?.id ?? ""), { name }],
      [actions.renameSender.bind(null, senders[2]?.id ?? ""), { name }],
    ),
  ).toEqual(["saved", senderNamed(name)]);
});

test('"Set up a test" pressed twice at once passes over the names that are taken', async () => {
  const accountId = await signIn();
  await addTestApp(prisma, { accountId, name: "test APP 1" }, HOSTED);
  await addApp(prisma, { accountId, name: "Test app 3", url: URL_OF_APP });
  for (const name of [" STRIPE ", "Stripe 2", "GitHub"])
    await addSender(prisma, { accountId, kind: "other", name });
  await Promise.all([
    setUpTest(prisma, accountId, HOSTED),
    setUpTest(prisma, accountId, HOSTED),
  ]);

  const { senders, apps } = await setUpOf(accountId);
  expect(apps.slice(2)).toMatchObject([
    { kind: "test_app", name: "Test app 2" },
    { kind: "test_app", name: "Test app 4" },
  ]);
  expect(senders.slice(3)).toMatchObject([
    { kind: "stripe", name: "Stripe 3" },
    { kind: "shopify", name: "Shopify" },
    { kind: "github", name: "GitHub 2" },
  ]);
});

/** Presses "Set up a test" while this rename has begun and waits to write to the table. */
async function setUpDuring(
  table: "App" | "Sender",
  accountId: string,
  rename: () => Promise<void>,
) {
  const waiting = async () => {
    const { rows } = await pool.query<{ count: number }>(
      "select count(*)::int from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
    );
    return rows[0]?.count;
  };
  const slow = await pool.connect();
  await slow.query(`begin; lock table "${table}" in share mode`);
  const renamed = rename();
  await until(async () => (await waiting()) === 1);
  const setUp = setUpTest(prisma, accountId, HOSTED);
  await until(async () => (await waiting()) === 2);
  await slow.query("commit");
  slow.release();
  await Promise.all([renamed, setUp]);
  return namesOf(accountId);
}

test('"Set up a test" works while an app is being given one of its names', async () => {
  const accountId = await signIn();
  const { id } = await addTestApp(prisma, { accountId, name: "Shop" }, HOSTED);
  const { apps } = await setUpDuring("App", accountId, () =>
    updateApp(prisma, accountId, id, { name: "Test app 1" }),
  );
  expect(apps).toEqual(["Test app 1", "Test app 2", "Test app 3"]);
});

test('"Set up a test" works while a sender is being given one of its names', async () => {
  const accountId = await signIn();
  const other = { accountId, kind: "other", name: "Shop" } as const;
  const { id } = await addSender(prisma, other);
  const { senders } = await setUpDuring("Sender", accountId, () =>
    renameSender(prisma, accountId, id, "Stripe"),
  );
  expect(senders).toEqual(["Stripe", "Stripe 2", "Shopify", "GitHub"]);
});

test("a rename of a sender that hangs in the middle holds up the account for a second at most", async () => {
  const accountId = await signIn();
  const sender = { accountId, kind: "other", name: "Shop" } as const;
  const { id } = await addSender(prisma, sender);
  const app = await addTestApp(prisma, { accountId, name: "Shop" }, HOSTED);
  const gate = await openGate(databaseUrl);
  const hanging = new pg.Pool({ connectionString: gate.url });
  hanging.on("error", () => {});
  try {
    gate.silenceNextThatSends('UPDATE "public"."Sender"');
    const rename = renameSender(createPrisma(hanging), accountId, id, "Stripe");
    const ended = expect(rename).rejects.toThrow();
    await until(async () => {
      const { rows } = await pool.query(
        "select from pg_stat_activity where datname = current_database() and state = 'idle in transaction'",
      );
      return rows.length > 0;
    });
    // It waits for the account, and Postgres stops it after 3 seconds.
    await updateApp(prisma, accountId, app.id, { name: "Orders app" });
    await ended;
  } finally {
    await gate.close();
    await hanging.end();
  }
  expect(await namesOf(accountId)).toEqual({
    senders: ["Shop"],
    apps: ["Orders app"],
  });
});

test("the migration renames the later ones of a name in one account, and from then on the database refuses a second one", async () => {
  const databaseUrl = await createOwnDatabase();
  const ownPool = new pg.Pool({ connectionString: databaseUrl });
  const old = createPrisma(ownPool);
  try {
    // As the database was before the migration.
    await ownPool.query(
      'drop index if exists "App_accountId_name_key", "Sender_accountId_name_key"',
    );
    const long = "x".repeat(80);
    const names = [
      "Orders app",
      "orders app ",
      "Orders app 2",
      "ORDERS APP",
      "Analytics",
      long,
      long,
    ];
    const riya = await signIn(old);
    const other = await signIn(old);
    for (const accountId of [riya, other])
      for (const name of accountId === riya ? names : ["Orders app"]) {
        await addApp(old, { accountId, name, url: URL_OF_APP });
        await addSender(old, { accountId, kind: "other", name });
      }
    const before = await findSendersAndApps(old, riya);

    const file =
      "../database/prisma/migrations/20261226235500_unique_names/migration.sql";
    const migration = readFileSync(new URL(file, import.meta.url), "utf8");
    await ownPool.query(migration);

    const unique = [
      "Orders app",
      "orders app 3",
      "Orders app 2",
      "ORDERS APP 4",
      "Analytics",
      long,
      `${"x".repeat(78)} 2`,
    ];
    const after = await findSendersAndApps(old, riya);
    expect(after).toEqual({
      senders: before.senders.map((sender, i) => ({
        ...sender,
        name: unique[i],
      })),
      apps: before.apps.map((app, i) => ({ ...app, name: unique[i] })),
    });
    expect(await namesOf(other, old)).toEqual({
      senders: ["Orders app"],
      apps: ["Orders app"],
    });
    await expect(
      addApp(old, { accountId: riya, name: " ANALYTICS", url: URL_OF_APP }),
    ).rejects.toThrow("You already have an app named");
    await expect(
      addSender(old, { accountId: riya, kind: "other", name: "analytics" }),
    ).rejects.toThrow("You already have a sender named");

    // Run once more it changes nothing.
    await ownPool.query(migration);
    expect(await findSendersAndApps(old, riya)).toEqual(after);
  } finally {
    await old.$disconnect();
    await ownPool.end();
  }
});
