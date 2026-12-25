import { randomBytes, randomInt } from "node:crypto";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createPrisma, openPool } from "database/client";
import { findEventPanel } from "database/event-panel";
import {
  countEventsByState,
  endOfSearch,
  findEvents,
  findNewerAndOlder,
  inTime,
  prepareSearch,
  SEARCHES_AT_ONCE,
} from "database/events";
import { findSearchProblem } from "database/event-text";
import { openQueue } from "database/open-queue";
import { countResendable, resendDeliveries } from "database/resend";
import { LONGEST_FILED_AT_ONCE } from "receiver/receive";
import { afterAll, expect, test } from "vitest";
import {
  apps,
  databaseUrl,
  pool,
  prisma,
  runWorker,
  sendTo,
  until,
  worker,
} from "./event-path.ts";

const boss = openQueue(pool, "pgboss");
afterAll(() => boss.stop());

/** An account with what posts an event of each kind and what searches its events, as the search box does. */
async function setUp() {
  const { accountId, post, addPoster, events } = await sendTo([], "stripe");
  return {
    accountId,
    events,
    postFromStripe: (body: object) => post(JSON.stringify(body)),
    postFromShopify: await addPoster("shopify"),
    postFromOther: await addPoster("other"),
    search: (text: string) =>
      findEvents(prisma, accountId, { search: text }, 50),
    /** The types of the events found, newest first. */
    find: async (text: string) =>
      (await findEvents(prisma, accountId, { search: text }, 50)).events.map(
        ({ type }) => type,
      ),
  };
}

test("a customer's email finds every event that holds it, from Stripe and from Shopify, in any case", async () => {
  const { postFromStripe, postFromShopify, search, find } = await setUp();
  await postFromStripe({
    type: "charge.succeeded",
    data: { object: { billing_details: { email: "Asha.Rao@example.com" } } },
  });
  await postFromStripe({
    type: "charge.failed",
    data: { object: { billing_details: { email: "vikram@example.com" } } },
  });
  await postFromShopify(
    JSON.stringify({ name: "#1042", email: "asha.rao@example.com" }),
    { "X-Shopify-Topic": "orders/create" },
  );

  expect(await search("asha.rao@example.com")).toMatchObject({
    count: 2,
    events: [
      {
        title: "Order #1042 created",
        customerEmail: "asha.rao@example.com",
        sender: { kind: "shopify" },
        deliveries: [],
      },
      { title: "charge.succeeded", sender: { kind: "stripe" } },
    ],
  });
  expect(await find("ASHA.RAO@Example.com")).toEqual([
    "orders/create",
    "charge.succeeded",
  ]);
});

test("an order number finds the events that hold it", async () => {
  const { postFromStripe, postFromShopify, find } = await setUp();
  const orders = { "X-Shopify-Topic": "orders/create" };
  await postFromShopify('{"name":"#1042","order_number":1042}', orders);
  await postFromShopify('{"name":"#1043","order_number":1043}', orders);
  await postFromStripe({
    type: "charge.succeeded",
    data: { object: { metadata: { order: "#1042" } } },
  });
  const both = ["charge.succeeded", "orders/create"];
  expect(await find("#1042")).toEqual(both);
  expect(await find("1042")).toEqual(both);
});

test("text inside an event from a sender of the kind Other finds it, JSON or not", async () => {
  const { postFromOther, search } = await setUp();
  await postFromOther('{"payer":{"email_address":"meera@example.com"}}');
  await postFromOther("name=Meera&reference=PAYID-7781");
  expect(await search("meera@example.com")).toMatchObject({
    count: 1,
    events: [{ sender: { kind: "other" }, title: null }],
  });
  expect((await search("payid-7781")).count).toBe(1);
  expect((await search("meera")).count).toBe(2);
});

test("our event ID, or the sender's own ID, finds exactly that event", async () => {
  const { postFromStripe, postFromShopify, events, search } = await setUp();
  const webhookId = "b54557e4-bdd9-4b37-8a5f-bf7d70bcd043";
  await postFromStripe({ id: "evt_1Q", type: "charge.succeeded" });
  await postFromShopify("{}", { "X-Shopify-Webhook-Id": webhookId });
  await postFromShopify("{}", { "X-Shopify-Webhook-Id": "another" });
  const [first, second, third] = (await events()).map(({ id }) => id);
  const idsFor = async (text = "") =>
    (await search(text)).events.map(({ id }) => id);

  expect(await idsFor(first)).toEqual([first]);
  expect(await idsFor(third?.toUpperCase())).toEqual([third]);
  expect(await idsFor("evt_1Q")).toEqual([first]);
  expect(await idsFor(webhookId)).toEqual([second]);
  // Only the whole ID counts: neither of these is in a body.
  expect(await idsFor(webhookId.slice(0, -1))).toEqual([]);
  expect(await idsFor(third?.slice(0, -1))).toEqual([]);
});

test("a pasted ID finds only the events with exactly that ID, and only those are re-sent", async () => {
  const app = apps.add();
  const { accountId, post, finished } = await sendTo([app.url], "stripe");
  const first = '{"id":"evt_1"}';
  const longer = '{"id":"evt_10"}';
  const mention = '{"id":"evt_2","previous":"evt_1","order":"evt_9"}';
  const again = '{"id":"evt_1","again":true}';
  for (const body of [first, longer, mention, again]) await post(body);
  await runWorker();
  await finished();

  const find = async (search: string) => {
    const { count, events } = await findEvents(
      prisma,
      accountId,
      { search },
      50,
    );
    expect(count).toBe(events.length);
    const saved = await prisma.event.findMany({
      where: { id: { in: events.map(({ id }) => id) } },
      orderBy: { id: "asc" },
    });
    return saved.map(({ body }) => Buffer.from(body).toString());
  };
  expect(await find(" evt_1 ")).toEqual([first, again]);
  expect(await find("evt_10")).toEqual([longer]);
  // Nobody's ID, so they are looked for in the bodies.
  expect(await find("evt_9")).toEqual([mention]);
  expect(await find("previous")).toEqual([mention]);

  const filters = { search: "evt_1" };
  expect(await countEventsByState(prisma, accountId, filters)).toMatchObject({
    delivered: 2,
  });
  const { deliveryIds, askedAt } = await countResendable(prisma, accountId, {
    filters,
  });
  await resendDeliveries(prisma, boss, accountId, deliveryIds, askedAt);
  await finished();
  const sentNow = app.requests.slice(4).map(({ body }) => body.toString());
  expect(sentNow.toSorted()).toEqual([again, first]);
});

test("an ID of another account's event is searched for as text", async () => {
  const mine = await setUp();
  const theirs = await setUp();
  await theirs.postFromStripe({ id: "evt_1" });
  await mine.postFromStripe({ id: "evt_2", previous: "evt_1" });
  expect((await mine.search("evt_1")).count).toBe(1);
});

test("Newer and Older in the panel stay inside what was found", async () => {
  const { accountId, postFromOther, events } = await setUp();
  for (const text of ["asha 1", "vikram", "asha 2", "vikram", "asha 3"])
    await postFromOther(text);
  const ids = (await events()).map(({ id }) => id);
  expect(
    await findNewerAndOlder(
      prisma,
      accountId,
      { search: "asha" },
      ids[2] ?? "",
    ),
  ).toEqual({ place: 2, newer: ids[4], older: ids[0] });
});

test.each([
  { typed: "50%", found: ["50% off"] },
  { typed: "a_b", found: ["a_b"] },
  { typed: "C:\\shop", found: ["C:\\shop"] },
  { typed: "%%%", found: [] },
  { typed: "___", found: [] },
  { typed: "\\\\\\", found: [] },
])("$typed is searched as it is typed", async ({ typed, found }) => {
  const { postFromOther, events, search } = await setUp();
  for (const text of ["50% off", "50 off", "a_b", "axb", "C:\\shop", "C:shop"])
    await postFromOther(text);
  const saved = await events();
  const list = await search(typed);
  expect(
    list.events.map(({ id }) =>
      Buffer.from(saved.find((one) => one.id === id)?.body ?? []).toString(),
    ),
  ).toEqual(found);
});

test.each([
  { typed: "Smith & Sons", body: '{"name":"Smith \\u0026 Sons"}' },
  { typed: "José", body: '{"name":"Jos\\u00e9"}' },
  { typed: "élodie", body: '{"name":"\\u00C9lodie"}' },
  { typed: "élodie béranger", body: '"\\u00c9lodie B\\u00e9ranger"' },
  { typed: "🎉🎉🎉", body: '"\\ud83c\\udf89\\ud83c\\udf89\\ud83c\\udf89"' },
  { typed: "https://shop.in/é", body: '"https:\\/\\/shop.in\\/\\u00e9"' },
  { typed: "Asha's & co", body: '"Asha\\u0027s \\u0026 co"' },
  { typed: 'the "big" box', body: '"the \\"big\\" box"' },
  { typed: "asha@example.com", body: "email=asha%40example.com&name=Asha" },
  { typed: "José Rao", body: "name=Jos%C3%A9+Rao" },
  { typed: "Asha Rao", body: "name=Asha%20Rao" },
  { typed: "école élan", body: '"\\u00c9cole \\u00e9lan"' },
  { typed: "shop.in/é&b", body: '"https:\\/\\/shop.in\\/é\\u0026b"' },
  { typed: "asha@example.com", body: '"asha\\u0040example.com"' },
  { typed: "asha+rao@example.com", body: "email=asha%2Brao%40example.com" },
  { typed: "page=a+b", body: '{"url":"/orders?page=a+b"}' },
  { typed: "Smith \\u0026 Sons", body: '"Smith & Sons"' },
  { typed: "100%", body: '"100% cotton, \\u0000 returns"' },
  { typed: "Asha+Rao", body: "name=Asha+Rao&order=1042" },
  { typed: "Asha Rao", body: "name=Asha+Rao&order=1042" },
  { typed: "name=Asha+Rao&order=1042", body: "name=Asha+Rao&order=1042" },
  { typed: "Jos%C3%A9+Rao", body: "name=Jos%C3%A9+Rao" },
  { typed: "asha+shop@example.com", body: "x=1&email=asha+shop@example.com" },
  { typed: "1+2", body: "total=1+2" },
  { typed: "José", body: "name=Jos%E9&x=1" },
  { typed: "%40", body: "email=asha%40example.com" },
  { typed: "u0026 Sons", body: '{"name":"Smith \\u0026 Sons"}' },
  { typed: '"order_number": 1042', body: '{"id":1,"order_number":1042}' },
  { typed: '"order_number":1042', body: '{ "order_number" : 1042 }' },
  { typed: '1042,   "note": "a  b"', body: '{"order":1042,"note":"a  b"}' },
  { typed: 'Rao, A", "note": "x: y', body: '{"name":"Rao, A","note":"x: y"}' },
  { typed: "[ 1041, 1042 ]", body: '{"orders":[1041,1042]}' },
  { typed: '"name": "Smith \\u0026 S', body: '{"name":"Smith \\u0026 Sons"}' },
  { typed: "first line second", body: "first line\r\nsecond line" },
])("$typed is found in $body", async ({ typed, body }) => {
  const { postFromOther, search } = await setUp();
  await postFromOther(body);
  await postFromOther("something else");
  expect((await search(typed)).count).toBe(1);
});

test.each([
  { typed: '"note": "a b"', body: '{"note":"a  b"}' },
  { typed: "98765 43210", body: '{"phone":"9876543210"}' },
  { typed: "Asha Rao", body: "AshaRao" },
])("$typed is not found in $body", async ({ typed, body }) => {
  const { postFromOther, search } = await setUp();
  await postFromOther(body);
  expect((await search(typed)).count).toBe(0);
});

test("whatever is copied from the payload in an event's panel finds that event", async () => {
  const { accountId, postFromOther, events, search } = await setUp();
  await postFromOther(
    '{"order":{"name":"#1042","lines":[{"title":"Kurta, \\"blue\\"","price":499.50},{"title":"Jos\\u00e9","tags":[]}]},"ok":true}',
  );
  await postFromOther('{"order":{"name":"#1043"}}');
  const [event] = await events();
  const panel = await findEventPanel(prisma, accountId, event?.id ?? "", "UTC");
  const payload = panel?.payload ?? "";
  expect(payload.split("\n").length).toBeGreaterThan(10);
  for (let from = 0; from + 40 <= payload.length; from += 7) {
    const copied = payload.slice(from, from + 40);
    expect((await search(copied)).events[0]?.id, copied).toBe(event?.id);
  }
  expect((await search(payload)).count).toBe(1);
});

test.each([
  { charset: "", bytes: "latin1" as const },
  { charset: "; charset=ISO-8859-1", bytes: "latin1" as const },
  { charset: '; charset="utf-16le"', bytes: "utf16le" as const },
])(
  "text that is not UTF-8 is found, sent as text/plain$charset",
  async ({ charset, bytes }) => {
    const { accountId, postFromOther, search } = await setUp();
    await postFromOther(
      new Uint8Array(Buffer.from("name: José Élan 25", bytes)),
      { "Content-Type": `text/plain${charset}` },
    );
    const { count, events } = await search("josé élan");
    expect(count).toBe(1);
    const id = events[0]?.id ?? "";
    expect((await findEventPanel(prisma, accountId, id, "UTC"))?.payload).toBe(
      "name: José Élan 25",
    );
  },
);

const TOO_SHORT = "Type at least 3 characters to search.";
test.each([
  { typed: "", problem: TOO_SHORT },
  { typed: "as", problem: TOO_SHORT },
  { typed: "  as  ", problem: TOO_SHORT },
  { typed: "é1", problem: TOO_SHORT },
  { typed: "🎉🎉", problem: TOO_SHORT },
  { typed: "a\0s", problem: TOO_SHORT },
  {
    typed: "x".repeat(501),
    problem: "Type at most 500 characters to search.",
  },
])("$typed finds nothing: $problem", async ({ typed, problem }) => {
  const { postFromOther, search } = await setUp();
  await postFromOther(`asha é1 🎉🎉 ${"x".repeat(501)}`);
  expect(findSearchProblem(typed)).toBe(problem);
  expect(await search(typed)).toEqual({ count: 0, events: [] });
  expect((await search("x".repeat(500))).count).toBe(1);
});

test("a search that finds nothing gives an empty list", async () => {
  const { postFromOther, search } = await setUp();
  await postFromOther("asha@example.com");
  expect(await search(" vikram@example.com\n")).toEqual({
    count: 0,
    events: [],
  });
});

test("a filter that nobody knows is refused, and then nothing is listed or re-sent", async () => {
  const app = apps.add();
  const { accountId, post, finished } = await sendTo([app.url], "other");
  await post("asha");
  await runWorker();
  await finished();
  const filters = { state: "delivered" as const, serch: "vikram" };
  const refused = 'There is no filter "serch"';
  await expect(findEvents(prisma, accountId, filters, 50)).rejects.toThrow(
    refused,
  );
  await expect(countResendable(prisma, accountId, { filters })).rejects.toThrow(
    refused,
  );
});

test("a search combines with the other filters", async () => {
  const { accountId, postFromStripe, postFromOther, search } = await setUp();
  await postFromStripe({ type: "one", note: "asha" });
  await postFromOther("asha");
  await postFromOther("vikram");
  const all = await search("asha");
  const senderId = all.events[0]?.sender.id;
  const found = await findEvents(
    prisma,
    accountId,
    { search: "asha", senderId },
    50,
  );
  expect([all.count, found.count]).toEqual([2, 1]);
});

test("the spaces around a pasted text do not matter", async () => {
  const { postFromOther, search } = await setUp();
  await postFromOther("asha@example.com");
  expect((await search("\tasha@example.com \n")).count).toBe(1);
});

test("a body that is not text is never found by text, causes no error and is found by our ID", async () => {
  const { postFromOther, events, search } = await setUp();
  const text = new TextEncoder().encode("asha@example.com");
  await postFromOther(new Uint8Array([...text, 0x00]));
  await postFromOther(new Uint8Array([0x89, 0x00, 0xff, ...text]));
  expect((await search("asha@example.com")).count).toBe(0);
  expect((await search("asha\0")).count).toBe(0);
  const [first] = await events();
  expect((await search(first?.id ?? "")).count).toBe(1);
});

/** Whether the index of the search has each event, the oldest first. */
const filed = async (events: () => Promise<{ isTextFiled: boolean }[]>) =>
  (await events()).map(({ isTextFiled }) => isTextFiled);

test("text in the last bytes of the largest event is found at once, while no worker runs, and once it is in the index", async () => {
  const { accountId, postFromStripe, events, search } = await setUp();
  await postFromStripe({
    id: "evt_large",
    first: "asha@example.com",
    middle: randomBytes(3_300_000).toString("base64"),
    last: "Vikram@example.com",
  });
  const isFound = async () => {
    for (const text of ["asha@example.com", "vikram@example.com", "evt_large"])
      expect((await search(text)).count, text).toBe(1);
  };
  await isFound();
  expect(await filed(events)).toEqual([false]);

  await runWorker();
  await until(async () => (await filed(events))[0] === true);
  await isFound();
  const [event] = await events();
  const id = event?.id ?? "";
  const panel = await findEventPanel(prisma, accountId, id, "UTC");
  expect(panel?.payload).toContain('"last": "Vikram@example.com"\n}');
});

const words = (one: (index: number) => string) =>
  Array.from({ length: LONGEST_FILED_AT_ONCE }, (_, index) => one(index));
test.each([
  ["words", words((index) => `${index.toString(36).padStart(5, "0")} `)],
  // The most work for the index: nearly every three signs in a row are new, and each sign is 3 bytes.
  [
    "Chinese signs",
    words(() => String.fromCharCode(0x4e00 + randomInt(20_000))),
  ],
])(
  "an event with the longest text that goes into the index while it is saved is accepted and found, and so is a longer one before and after it is in there, all different %s",
  async (_, signs) => {
    const { postFromOther, events, search } = await setUp();
    const text = `${signs.join("").slice(0, LONGEST_FILED_AT_ONCE - 1)}.`;
    await postFromOther(text);
    await postFromOther(`${text}.`);
    expect(await filed(events)).toEqual([true, false]);
    const areFound = async () => {
      expect((await search(text.slice(0, 60))).count).toBe(2);
      expect((await search(text.slice(-60))).count).toBe(2);
    };
    await areFound();
    await runWorker();
    await until(async () => !(await filed(events)).includes(false));
    await areFound();
  },
);

test("a worker that dies while it files a large event leaves the work to the next one, and the event is found all along", async () => {
  const { postFromOther, events, search } = await setUp();
  await postFromOther(`${"x".repeat(300_000)} vikram@example.com`);
  const [event] = await events();
  const holder = await pool.connect();
  await holder.query("begin");
  await holder.query('select from "Event" where id = $1 for update', [
    event?.id,
  ]);
  const first = await runWorker();
  const filing = async () => {
    const { rows } = await pool.query<{ pid: number }>(
      `select pid from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
    );
    return rows;
  };
  await until(async () => (await filing()).length === 1);
  await first.kill();
  // Postgres does not notice by itself that the program is gone, and would finish its update.
  for (const { pid } of await filing())
    await pool.query("select pg_terminate_backend($1)", [pid]);
  await holder.query("rollback");
  holder.release();
  expect(await filed(events)).toEqual([false]);
  expect((await search("vikram@example.com")).count).toBe(1);

  await runWorker();
  await until(async () => (await filed(events))[0] === true);
  expect((await search("vikram@example.com")).count).toBe(1);
}, 40_000);

test("an event whose text cannot be filed does not hold up the older ones, and is tried again", async () => {
  const { postFromOther, events } = await setUp();
  for (const name of ["asha", "broken"])
    await postFromOther(`${name} ${"x".repeat(300_000)}`);
  await pool.query(`
    create function break_filing() returns trigger language plpgsql as $$ begin raise 'broken'; end $$;
    create trigger break_filing before update on "Event" for each row
      when (new."bodyText" like 'broken%') execute function break_filing()`);
  try {
    await runWorker();
    await until(async () => (await filed(events))[0] === true);
    expect(await filed(events)).toEqual([true, false]);
  } finally {
    await pool.query("drop function break_filing cascade");
  }
  await until(async () => (await filed(events))[1] === true);
}, 40_000);

/** Leaves the saved events as the version before there was a search did. */
const makeOlder = () =>
  pool.query(`
    update "Event" set "isTextReady" = default, "isTextFiled" = default,
      "bodyText" = case when position('\\xe9'::bytea in body) = 0 then convert_from(body, 'UTF8') end`);

test("an older event that cannot be read does not hold up the others, and is tried again", async () => {
  const { postFromOther, events } = await setUp();
  for (const name of ["asha", "broken"]) await postFromOther(name);
  await makeOlder();
  const broken = (await events())[1]?.id ?? "";
  const areFiled = async () => {
    const { rows } = await pool.query<{ isTextFiled: boolean }>(
      'select "isTextFiled" from "Event" order by id',
    );
    return rows.map(({ isTextFiled }) => isTextFiled);
  };
  const { rows } = await pool.query<{ others: string }>(
    `select string_agg(quote_ident(column_name), ', ') as others from information_schema.columns
    where table_name = 'Event' and column_name <> 'body'`,
  );
  // An ID is not hexadecimal because of its dashes, so whoever reads this one body gets an error.
  await pool.query(`
    alter table "Event" rename to "SavedEvent";
    create view "Event" as select ${rows[0]?.others ?? ""},
      case when id = '${broken}' then decode(id::text, 'hex') else body end as body from "SavedEvent"`);
  try {
    await runWorker();
    await until(async () => (await areFiled())[0] === true);
    expect(await areFiled()).toEqual([true, false]);
  } finally {
    await pool.query(
      'drop view "Event"; alter table "SavedEvent" rename to "Event"',
    );
  }
  await until(async () => (await areFiled())[1] === true);
}, 40_000);

test("for a pasted ID of an event the older events are not read one by one", async () => {
  const { accountId, postFromOther, events, search } = await setUp();
  await postFromOther("asha");
  const [event] = await events();
  const id = event?.id ?? "";
  // Only a search that reads the body finds an ID that is written like this.
  await postFromOther(`{"about":"${id.replace("-", "\\u002d")}"}`);
  await makeOlder();
  const read = async (text: string) =>
    (await prepareSearch(prisma, accountId, { search: text })).olderIds;
  expect(await read(id.slice(0, -1))).toHaveLength(1);
  expect(await read(id)).toEqual([]);
  expect((await search(id)).events.map((one) => one.id)).toEqual([id]);
});

test("an event from before there was a search is found at once in every way, and again when a worker has filed it", async () => {
  const { accountId, postFromOther, events, search } = await setUp();
  await postFromOther('{"name":"Asha \\u0026 Sons", "id": 7}');
  await postFromOther("name=Asha+Rao");
  await postFromOther(new Uint8Array(Buffer.from("José", "latin1")));
  await postFromOther("vikram");
  await makeOlder();
  const areFound = async () => {
    for (const text of ["ASHA & SONS", 'sons","id":7', "Asha Rao", "+rao"])
      expect((await search(text)).count, text).toBe(1);
    expect((await search("josé")).count).toBe(1);
    expect((await search("asha")).count).toBe(2);
    expect((await search("nobody")).count).toBe(0);
    expect(
      await findNewerAndOlder(
        prisma,
        accountId,
        { search: "asha" },
        (await events())[1]?.id ?? "",
      ),
    ).toMatchObject({ place: 1, older: (await events())[0]?.id });
  };
  await areFound();

  await runWorker();
  await until(async () => (await filed(events)).every(Boolean));
  await areFound();
});

test("an event that GitHub sends as a form is found by a word inside its JSON, and shows that JSON and its title", async () => {
  const { accountId, addPoster } = await sendTo([], "stripe");
  const post = await addPoster("github");
  const json = JSON.stringify({
    ref: "refs/heads/main",
    repository: { full_name: "riya-shop/orders" },
    commits: [{ message: "Fix Béla's refund + rounding & tax" }],
    padding: "x".repeat(300_000),
    head_commit: { message: "Later & more" },
  });
  await post(new URLSearchParams({ payload: json }).toString(), {
    "Content-Type": "application/x-www-form-urlencoded",
    "X-GitHub-Event": "push",
  });
  const search = (text: string) =>
    findEvents(prisma, accountId, { search: text }, 50);
  const { count, events } = await search("béla's refund + rounding & TAX");
  expect(count).toBe(1);
  // Also as it was sent.
  expect((await search("payload=%7B%22ref%22")).count).toBe(1);
  const id = events[0]?.id ?? "";
  const panel = await findEventPanel(prisma, accountId, id, "UTC");
  expect(panel?.payload).toContain('"full_name": "riya-shop/orders"');

  await runWorker();
  await until(async () => (await search("later & more")).count === 1);
});

test("the same text in two accounts is found only in the account that searches", async () => {
  const [riya, other] = [await setUp(), await setUp()];
  for (const { postFromStripe } of [riya, other])
    await postFromStripe({ id: "evt_same", note: "asha@example.com" });
  const [[hers], [theirs]] = [await riya.events(), await other.events()];
  for (const text of ["asha@example.com", "evt_same", hers?.id ?? ""])
    expect((await riya.search(text)).events.map(({ id }) => id)).toEqual([
      hers?.id,
    ]);
  expect((await riya.search(theirs?.id ?? "")).count).toBe(0);
});

test("re-sending everything that was found leaves the other events alone, and a search too short re-sends nothing", async () => {
  const app = apps.add();
  const { accountId, post, events, finished } = await sendTo(
    [app.url],
    "other",
  );
  for (const text of ["asha 1", "vikram", "asha 2"]) await post(text);
  await runWorker();
  await finished();
  await worker?.stop();
  // Found too, and still on its way.
  await post("asha 3");
  const ask = (search: string) =>
    countResendable(prisma, accountId, { filters: { search } });
  expect(await ask("as")).toMatchObject({ apps: [], deliveryIds: [] });
  const { apps: perApp, deliveryIds, askedAt } = await ask("asha");
  expect(perApp).toMatchObject([{ count: 2 }]);
  const [first, , third] = await events();
  expect(deliveryIds).toEqual(
    [first, third].map((event) => event?.deliveries[0]?.id),
  );
  expect(
    await resendDeliveries(prisma, boss, accountId, deliveryIds, askedAt),
  ).toBe(2);
  await runWorker();
  await finished();
  const sentNow = app.requests.slice(3).map(({ body }) => body.toString());
  expect(sentNow.toSorted()).toEqual(["asha 1", "asha 2", "asha 3"]);
});

test("the count of each state is what the list holds for that state, whatever is searched", async () => {
  const [orders, inventory] = [apps.add(), apps.add()];
  orders.answer = ({ body }) => ({
    status: body.toString().includes("bad") ? 500 : 200,
  });
  const urls = [orders.url, inventory.url];
  const { accountId, post, addPoster, events, finished } = await sendTo(urls);
  const other = await sendTo(urls, "other");
  const postFromOther = await addPoster("other");
  await post('{"id":"evt_1","note":"Asha 50%"}');
  await post('{"id":"evt_2","note":"asha 500 bad"}');
  await postFromOther("asha bad");
  await postFromOther("vikram");
  await other.post("asha 50%");
  await runWorker({
    secondsBetweenTries: [0, 0, 0, 0],
    failuresInARowBeforePause: 100,
  });
  await finished();
  await other.finished();
  const [first] = await events();
  const { id: appId } = await prisma.app.findFirstOrThrow({
    where: { accountId, url: orders.url },
  });

  const count = (filters: Parameters<typeof findEvents>[2]) =>
    countEventsByState(prisma, accountId, filters);
  const none = { waiting: 0, delivered: 0, stuck: 0, not_sent: 0 };
  expect(await count({})).toEqual({ ...none, delivered: 4, stuck: 2 });
  expect(await count({ search: " ASHA " })).toEqual({
    ...none,
    delivered: 3,
    stuck: 2,
  });
  expect(await count({ search: "asha", appId })).toEqual({
    ...none,
    delivered: 1,
    stuck: 2,
  });
  expect(
    await count({ search: "asha", appId, senderId: first?.senderId }),
  ).toEqual({ ...none, delivered: 1, stuck: 1 });
  for (const search of ["50%", "evt_1", first?.id])
    expect(await count({ search }), search).toEqual({ ...none, delivered: 1 });
  for (const search of ["as", "nobody"])
    expect(await count({ search }), search).toEqual(none);
});

test("events are accepted while each step of the database update for the search waits and builds", async () => {
  const { postFromStripe, postFromOther, find } = await setUp();
  await postFromStripe({ type: "older", email: "Asha@example.com" });
  // As it was before the update.
  await pool.query(`
    drop index "Event_senderEventId_idx";
    alter table "Event" drop column "isTextFiled", drop column "isTextReady";
    update "Event" set "bodyText" = convert_from(body, 'UTF8')`);
  const [addColumn = "", ...indexes] = globSync(
    join(
      import.meta.dirname,
      "../database/prisma/migrations/*_search_*/migration.sql",
    ),
  )
    .toSorted()
    .map((file) => readFileSync(file, "utf8"));
  expect(indexes).toHaveLength(3);

  const saving = await pool.connect();
  /** Runs the step while another save is still open. The step has to wait for that save, and no new save for the step. */
  const besideASave = async (sql: string, meanwhile: () => Promise<void>) => {
    await saving.query('begin; lock table "Event" in row exclusive mode');
    const step = pool.query(sql);
    // Its error is read below.
    step.catch(() => undefined);
    try {
      await until(async () => {
        const { rowCount } = await pool.query(
          "select from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
        );
        return rowCount === 1;
      });
      await meanwhile();
    } finally {
      await saving.query("rollback");
    }
    await step;
  };
  try {
    // Saves do wait for this one, so it gives up long before a sender would be told 503.
    const startedAt = performance.now();
    await expect(besideASave(addColumn, () => sleep(2_500))).rejects.toThrow(
      "lock timeout",
    );
    expect(performance.now() - startedAt).toBeLessThan(4_000);
    await pool.query(addColumn);
    for (const index of indexes)
      await besideASave(index, async () => {
        for (let sent = 0; sent < 3; sent += 1)
          await postFromOther("vikram@example.com");
      });
  } finally {
    saving.release();
  }

  const { rows } = await pool.query(
    `select indisvalid as "isValid" from pg_index
    where indexrelid::regclass::text in ('"Event_text_not_filed"', '"Event_bodyText_idx"', '"Event_senderEventId_idx"')`,
  );
  expect(rows).toEqual([
    { isValid: true },
    { isValid: true },
    { isValid: true },
  ]);
  expect(await find("vikram@example.com")).toHaveLength(9);
  expect(await find("asha@example.com")).toEqual(["older"]);
}, 60_000);

test("however many copies of the dashboard search, only a few searches run at once, and none is lost", async () => {
  const { accountId, postFromOther } = await setUp();
  await postFromOther("asha");
  const copies = [1, 2, 3].map(() => openPool(databaseUrl, { max: 4 }));
  const slow = await pool.connect();
  const running = async () => {
    // Not on `slow`: inside a transaction Postgres repeats its first answer.
    const { rowCount } = await pool.query(
      `select from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
    );
    return rowCount;
  };
  await slow.query('begin; lock table "Event" in access exclusive mode');
  const answers = Promise.allSettled(
    copies.flatMap((copy) =>
      [1, 2, 3, 4].map(() =>
        findEvents(createPrisma(copy), accountId, { search: "asha" }, 50),
      ),
    ),
  );
  try {
    await until(async () => (await running()) === SEARCHES_AT_ONCE);
    await sleep(1_000);
    expect(await running()).toBe(SEARCHES_AT_ONCE);
  } finally {
    await slow.query("rollback");
    slow.release();
    await answers;
    await Promise.all(copies.map((copy) => copy.end()));
  }
  for (const answer of await answers)
    expect(answer).toMatchObject({ status: "fulfilled", value: { count: 1 } });
}, 30_000);

test("a search that is stopped while older events are not in the index yet says how many there still are", async () => {
  const { accountId, postFromOther } = await setUp();
  for (const name of ["asha", "vikram"]) await postFromOther(name);
  await makeOlder();
  const prepared = await prepareSearch(prisma, accountId, {
    search: "asha",
    searchUntil: Date.now() + 1_500,
  });
  const slow = await pool.connect();
  await slow.query('begin; lock table "Event" in access exclusive mode');
  try {
    await expect(findEvents(prisma, accountId, prepared, 50)).rejects.toThrow(
      "This search took too long. Type more of the text. 2 events are still being prepared for search, which makes it slower.",
    );
  } finally {
    await slow.query("rollback");
    slow.release();
  }
});

test("a search that gets no turn, because others take all of them, says that and not to type more", async () => {
  const { accountId, postFromOther, search } = await setUp();
  await postFromOther("asha");
  const others = await pool.connect();
  await others.query("begin");
  await others.query(
    "select pg_advisory_xact_lock(hashtext('search'), place) from generate_series(1, $1::int) place",
    [SEARCHES_AT_ONCE],
  );
  try {
    await expect(
      findEvents(
        prisma,
        accountId,
        { search: "asha", searchUntil: Date.now() + 1_000 },
        50,
      ),
    ).rejects.toThrow(
      "Too many searches are running at the moment. Try again shortly.",
    );
  } finally {
    await others.query("rollback");
    others.release();
  }
  expect((await search("asha")).count).toBe(1);
});

test("a dashboard that freezes in the middle of a search loses its turn when the time is over, and says that it took too long", async () => {
  const turns = async () => {
    const { rowCount } = await pool.query(
      "select from pg_locks where locktype = 'advisory' and classid = hashtext('search')::oid",
    );
    return rowCount;
  };
  const own = openPool(databaseUrl, { max: 1 });
  const frozen = inTime(
    createPrisma(own),
    { search: "asha", searchUntil: Date.now() + 1_000 },
    () => sleep(1_700),
  );
  const ended = Promise.allSettled([frozen]);
  await until(async () => (await turns()) === 1);
  // Before Prisma itself would give it up, which a frozen program can't.
  await sleep(1_300);
  expect(await turns()).toBe(0);
  const message = "This search took too long. Type more of the text.";
  expect(await ended).toMatchObject([{ reason: { message } }]);
  await own.end();
});

test("Postgres itself stops a search after 8 seconds, all that a page reads together, and she reads what to do", async () => {
  const { accountId } = await setUp();
  // As many connections as the dashboard has for searches, fewer than one page reads at once.
  const few = openPool(databaseUrl, { max: 4 });
  const reader = createPrisma(few);
  const slow = await pool.connect();
  // Whoever reads events has to wait for this one.
  await slow.query('begin; lock table "Event" in access exclusive mode');
  const filters = { search: "asha", searchUntil: endOfSearch() };
  const startedAt = performance.now();
  const seconds = async (search: Promise<unknown>) => {
    await expect(search).rejects.toThrow(
      "This search took too long. Type more of the text.",
    );
    return (performance.now() - startedAt) / 1000;
  };
  const searches = Promise.allSettled([
    seconds(findEvents(reader, accountId, filters, 50)),
    seconds(countEventsByState(reader, accountId, filters)),
    seconds(countEventsByState(reader, accountId, filters)),
    seconds(countResendable(reader, accountId, { filters })),
  ]);
  await Promise.race([searches, sleep(12_000)]);
  await sleep(500);
  const { rows: stillRunning } = await slow.query(
    `select query from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
  );
  await slow.query("rollback");
  slow.release();
  const ended = await searches;
  await few.end();

  expect(stillRunning).toEqual([]);
  for (const result of ended) {
    expect(result).toMatchObject({ status: "fulfilled" });
    if (result.status !== "fulfilled") continue;
    expect(result.value).toBeGreaterThan(7.5);
    expect(result.value).toBeLessThan(10);
  }
}, 30_000);
