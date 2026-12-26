import { pauseApp, resumeApp, tryAppNow } from "database/controls";
import { openQueue } from "database/open-queue";
import { rules } from "database/rules";
import type { ReactNode } from "react";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import {
  apps,
  pool,
  prisma,
  resend,
  runWorker,
  sendTo,
  until,
} from "./event-path.ts";
import { at, lookForMessagesAt } from "./look-for-messages.ts";

const login = vi.hoisted(() => ({ accountId: "" }));

// Clerk signs in only with its own servers. Everything after the sign-in is real.
vi.mock("../dashboard/lib/account.ts", async () => {
  const { prisma } = await import("./event-path.ts");
  return {
    prisma,
    getAccount: () => ({ id: login.accountId, timeZone: "Asia/Kolkata" }),
  };
});

const worker = vi.hoisted(() => ({ button: "Send all" }));

// The worker wrote "Press Resume" before the button said "Send all", and those messages are still on the page.
vi.mock("../worker/words.ts", async (importActual) => {
  const words = await importActual<typeof import("../worker/words.ts")>();
  const asWritten = (said: { subject: string; paragraphs: string[] }) => ({
    ...said,
    paragraphs: said.paragraphs.map((text) =>
      text.replace("Press Send all", `Press ${worker.button}`),
    ),
  });
  return {
    ...words,
    failingWords: (...facts: Parameters<typeof words.failingWords>) =>
      asWritten(words.failingWords(...facts)),
    stillFailingWords: (...facts: Parameters<typeof words.stillFailingWords>) =>
      asWritten(words.stillFailingWords(...facts)),
  };
});

// Not a plain import: the types of the dashboard are checked with its own settings, not with those of the tests.
const { renderToStaticMarkup } = await vi.importActual<{
  renderToStaticMarkup: (page: ReactNode) => string;
}>("../dashboard/node_modules/react-dom/server.js");

// As the dashboard has it.
const queue = openQueue(pool, "pgboss");
afterAll(() => queue.stop());

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const NO_INBOX =
  "Not emailed. This login has no real inbox. Sign up with your own email to get this by email.";
const LIMIT_REACHED = "Email limit reached for today.";

beforeAll(() =>
  // The worker sends and checks here, and its schedule finds nothing to do, so each look is one of the test's own.
  pool.query(`
    create function skip() returns trigger language plpgsql as $$ begin return null; end $$;
    create trigger no_looks before insert on pgboss.job for each row when (new.name = 'messages') execute function skip()`),
);

const { emailsPerAccount } = rules;
afterEach(() => {
  rules.emailsPerAccount = emailsPerAccount;
  worker.button = "Send all";
});

const textOf = (html: string) =>
  html
    .replace(/<[^>]+>/g, "")
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&amp;", "&");

/** What the owner gets when she opens the Messages page at this time. */
async function openPage(time = Date.now()) {
  const { default: MessagesPage } = await vi.importActual<{
    default: (props: {
      searchParams: Promise<Record<string, string>>;
    }) => Promise<ReactNode>;
  }>("../dashboard/app/(dashboard)/messages/page.tsx");
  const html = await at(time, async () =>
    renderToStaticMarkup(
      await MessagesPage({ searchParams: Promise.resolve({}) }),
    ),
  );
  const [above = "", list = ""] = html.split("<ul");
  return {
    text: textOf(html),
    above: textOf(above),
    rows: list
      .split("<li")
      .slice(1)
      .map((row) => {
        const [opened = ""] = /<details[^]*<\/details>/.exec(row) ?? [];
        return {
          short: textOf(`<li${row.replace(opened, "")}`),
          opened: textOf(opened),
          links: [
            ...row.replace(opened, "").matchAll(/<a [^>]*href="([^"]*)"/g),
          ].map(([, href]) => href?.replaceAll("&amp;", "&")),
        };
      }),
  };
}

/** An account with an app that fails and then works again, and the look for the message about each. */
async function openAccount(hasRealInbox = true) {
  const app = apps.add();
  app.switch = "failing";
  const account = await sendTo([app.url], "stripe", hasRealInbox);
  login.accountId = account.accountId;
  await runWorker({
    secondsBetweenTries: [0, 0, 0, 0],
    secondsBetweenChecks: 1,
    secondsBetweenLaterChecks: 1,
  });
  const failingAt = Date.now() + 31 * MINUTE;
  const workingAt = failingAt + 2 * MINUTE;
  const isOpen = async () => (await account.outagesOf(app.url)).open !== null;
  return {
    ...account,
    failingAt,
    workingAt,
    fails: async () => {
      await account.post();
      await until(isOpen);
      await lookForMessagesAt(failingAt);
      expect(await account.messages()).toHaveLength(1);
    },
    worksAgain: async () => {
      app.switch = "working";
      await until(async () => !(await isOpen()));
      await account.finished();
      await lookForMessagesAt(workingAt);
      expect(await account.messages()).toHaveLength(2);
    },
  };
}

test("each message is a short row that opens the whole email, and one line above says why none was emailed", async () => {
  const owner = await openAccount(false);
  const empty = await openPage();
  expect(empty.text).toContain("No messages yet.");
  expect(empty.text).not.toContain("Not emailed");
  await owner.fails();
  await owner.worksAgain();

  const { text, above, rows } = await openPage(owner.workingAt);
  const messages = await owner.messages();
  expect(rows).toHaveLength(2);
  for (const [index, { subject, body, app }] of messages.entries()) {
    const { short, opened, links } = rows[index] ?? {};
    expect(short).toContain(subject);
    expect(links).toEqual([`/apps/${app.id}`]);
    expect(opened).toContain("Show full message");
    expect(opened).toContain(body.replaceAll("\n\n", ""));
  }
  const [workingAgain, failing] = rows;
  expect(workingAgain?.short).toMatch(/Recovered.*Nothing needs you\./);
  expect(failing?.short).toMatch(/Failing.*has failed every delivery since/);
  expect(failing?.short).not.toContain("You do not need to re-send anything.");
  expect(failing?.opened).toContain("You do not need to re-send anything.");
  expect(above).toContain(NO_INBOX);
  expect(text.split("Not emailed")).toHaveLength(2);
  expect(text).not.toContain(LIMIT_REACHED);
}, 30_000);

test("both messages about an app that answers 429 say Rate limited", async () => {
  const owner = await openAccount();
  for (const app of apps.all())
    app.answer = () =>
      app.switch === "failing" ? { status: 429 } : { status: 200 };
  await owner.fails();
  const [message] = (await openPage(owner.failingAt)).rows;
  expect(message?.short).toMatch(
    /^Rate limited.*Orders app is rate limited\. 1 event is waiting/,
  );
  expect(message?.short).not.toContain("Failing");

  await lookForMessagesAt(owner.failingAt + DAY);
  const [reminder] = (await openPage(owner.failingAt + DAY)).rows;
  expect(reminder?.short).toMatch(
    /^Rate limited.*Orders app is still rate limited/,
  );
}, 30_000);

test("when only some were not emailed, those rows say so, the reason is in the message, and the limit has its banner", async () => {
  const owner = await openAccount();
  rules.emailsPerAccount = 1;
  await owner.fails();
  await owner.worksAgain();

  const { above, rows } = await openPage(owner.workingAt);
  const [notEmailed, emailed] = rows;
  expect(above).toContain(
    `${LIMIT_REACHED} New messages appear here but are not emailed until `,
  );
  expect(above).not.toContain("Not emailed");
  expect(notEmailed?.short).toContain("Not emailed");
  expect(notEmailed?.short).not.toContain("The limit of");
  expect(notEmailed?.opened).toContain(
    "Not emailed. The limit of 1 emails in 24 hours was reached.",
  );
  expect(emailed?.short).not.toContain("Not emailed");
  expect(emailed?.opened).not.toContain("Not emailed");
}, 30_000);

test("messages that were not emailed for different reasons each say their own", async () => {
  const owner = await openAccount();
  const message = "You have exceeded your daily email sending quota.";
  resend.answer = () => ({
    status: 429,
    body: { statusCode: 429, name: "daily_quota_exceeded", message },
  });
  await owner.fails();
  rules.emailsPerAccount = 0;
  await owner.worksAgain();

  const { above, rows } = await openPage(owner.workingAt);
  expect(above).not.toContain("Not emailed");
  for (const { short } of rows) expect(short).toContain("Not emailed");
  expect(rows[0]?.opened).toContain("Not emailed. The limit of");
  expect(rows[0]?.opened).not.toContain(message);
  expect(rows[1]?.opened).toContain(message);
}, 30_000);

test.each([
  [1, "The event is saved. Re-send it in Catchup when the app is ready."],
  [2, "The events are saved. Re-send them in Catchup when the app is ready."],
])(
  "the row about %i stuck shows the last reply and what to do, and its link names the app's stuck events",
  async (stuck, toDo) => {
    const app = apps.add();
    app.answer = () => ({ status: 422, body: "No such order." });
    const owner = await sendTo([app.url]);
    login.accountId = owner.accountId;
    await runWorker({ secondsBetweenTries: [] });
    for (let sent = 0; sent < stuck; sent += 1) await owner.post();
    await owner.finished();
    await lookForMessagesAt(Date.now());

    const { text, rows } = await openPage();
    const [message] = await owner.messages();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.short).toMatch(/^Stuck/);
    expect(rows[0]?.short).toContain(
      `${message?.subject ?? ""}Last reply from the app: 422 Unprocessable Entity, No such order.${toDo}See the stuck events`,
    );
    expect(rows[0]?.links).toEqual([
      `/events?state=stuck&app=${message?.app.id ?? ""}`,
    ]);
    expect(rows[0]?.opened).toContain(message?.body.replaceAll("\n\n", ""));
    expect(text).not.toContain("Not emailed");
  },
  30_000,
);

test.each(["Send all", "Resume"])(
  "the row of an app that we still try for one sender says to press %s for the senders we stopped trying",
  async (button) => {
    worker.button = button;
    const owner = await openAccount();
    const posters = [
      await owner.addPoster("shopify"),
      await owner.addPoster("github"),
    ];
    for (const post of [owner.post, ...posters]) await post();
    const routesWhere = (where: object) => prisma.route.count({ where });
    await until(async () => (await routesWhere({ state: "paused" })) === 3);
    /** 3 days go by for the checks of this sender, and the next one is the last. */
    const stopTrying = async (kind: string, stopped: number) => {
      await pool.query(
        `update "Route" set "pausedAt" = "pausedAt" - interval '3 days'
       where "senderId" = (select id from "Sender" where kind = $1::"SenderKind")`,
        [kind],
      );
      await until(
        async () =>
          (await routesWhere({ checkingStoppedAt: { not: null } })) === stopped,
      );
    };
    await stopTrying("shopify", 1);
    await lookForMessagesAt(owner.failingAt);
    await stopTrying("github", 2);
    await lookForMessagesAt(owner.failingAt + DAY);

    const { rows } = await openPage(owner.failingAt + DAY);
    expect((await owner.messages()).map(({ kind }) => kind)).toEqual([
      "still_failing",
      "failing",
    ]);
    const [still, failing] = rows;
    expect(failing?.short).toMatch(
      new RegExp(
        String.raw`for \d+ minutes now\.We have stopped trying Shopify\. Its events are saved\. Press ${button} when the app is fixed\.Open Orders app in Catchup$`,
      ),
    );
    expect(still?.short).toMatch(
      new RegExp(
        String.raw`3 events are waiting\.We have stopped trying (Shopify and GitHub|GitHub and Shopify)\. Their events are saved\. Press ${button} when the app is fixed\.Open Orders app in Catchup$`,
      ),
    );
  },
  30_000,
);

test.each([
  [
    1,
    "5 delivered, 1 is stuck.The stuck event failed 5 times and we stopped trying. Re-send it in Catchup when the app is ready.",
  ],
  [
    2,
    "9 delivered, 2 are stuck.Each stuck event failed 5 times and we stopped trying. Re-send them in Catchup when the app is ready.",
  ],
])(
  "the row of an app that works again with %i stuck says to re-send",
  async (stuck, says) => {
    const app = apps.add();
    app.switch = "failing";
    const owner = await sendTo([app.url]);
    const { accountId } = owner;
    login.accountId = accountId;
    // More than the stuck events fail in a row, so that they do not pause it again.
    const events = stuck * 5 + 1;
    await runWorker({
      secondsBetweenTries: [2, 0, 0, 0],
      secondsBetweenChecks: 600,
      failuresInARowBeforePause: events,
    });
    for (let sent = 0; sent < events; sent += 1)
      await owner.post(sent > 0 && sent <= stuck ? "bad" : "good");
    const outage = async () => (await owner.outagesOf(app.url)).open;
    await until(async () => (await outage())?.waiting === events);
    const failingAt = Date.now() + 31 * MINUTE;
    await lookForMessagesAt(failingAt);
    app.answer = ({ body }) => ({
      status: body.toString() === "bad" ? 500 : 200,
    });
    const { id: appId } = await prisma.app.findFirstOrThrow();
    await tryAppNow(prisma, queue, accountId, appId);
    await until(async () => (await outage()) === null);
    await owner.finished();
    await lookForMessagesAt(failingAt + MINUTE);

    const { rows } = await openPage(failingAt + MINUTE);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.short).toMatch(/^Recovered/);
    expect(rows[0]?.short).toContain(`${says}Open Orders app in Catchup`);
  },
  30_000,
);

test("the rows of an app that still fails and of one we stopped trying do not say again what the subject says", async () => {
  const owner = await openAccount();
  await owner.fails();
  await lookForMessagesAt(owner.failingAt + DAY);
  // 3 days go by for the checks of the app, and the next one is the last.
  await pool.query(
    `update "Route" set "pausedAt" = "pausedAt" - interval '3 days'`,
  );
  await until(
    async () =>
      (await prisma.route.count({
        where: { checkingStoppedAt: { not: null } },
      })) === 1,
  );
  await lookForMessagesAt(owner.failingAt + 3 * DAY);

  const { rows } = await openPage(owner.failingAt + 3 * DAY);
  const messages = await owner.messages();
  expect(messages.map(({ kind }) => kind)).toEqual([
    "stopped_trying",
    "still_failing",
    "failing",
  ]);
  const [stopped, still] = rows;
  expect(stopped?.short).toMatch(
    /^Stopped trying.*\[Action needed\] Orders app has failed for 3 days and we have stopped trying1 event is saved\. Press Send all when the app is fixed\.Open Orders app in Catchup$/,
  );
  expect(still?.short).toMatch(
    /^Failing.*\[Action needed\] Orders app is still failingSince \w+ \d\d:\d\d UTC\. 1 event is waiting\.Open Orders app in Catchup$/,
  );
  for (const [index, { body }] of messages.entries())
    expect(rows[index]?.opened).toContain(body.replaceAll("\n\n", ""));
}, 30_000);

test("the row of an app that its owner paused says since when, and not again that it is paused", async () => {
  const owner = await sendTo([apps.add().url]);
  login.accountId = owner.accountId;
  await runWorker();
  const { id: appId } = await prisma.app.findFirstOrThrow();
  await pauseApp(prisma, queue, owner.accountId, appId);
  await owner.post();
  const remindedAt = Date.now() + 61 * MINUTE;
  await lookForMessagesAt(remindedAt);

  const { rows } = await openPage(remindedAt);
  const [message] = await owner.messages();
  expect(rows).toHaveLength(1);
  expect(rows[0]?.short).toMatch(
    /^Paused by you.*\[Action needed\] You paused Orders app and it is still pausedPaused (on \w+ )?at \d\d:\d\d UTC\. 1 event is waiting\. Press Resume to send it\.Open Orders app in Catchup$/,
  );
  expect(rows[0]?.opened).toContain(message?.body.replaceAll("\n\n", ""));
  await resumeApp(prisma, queue, owner.accountId, appId);
  await owner.finished();
}, 30_000);

test("a row says that its email is on its way until it has gone out", async () => {
  const owner = await openAccount();
  resend.answer = () => ({ status: 503, body: {} });
  await owner.fails();
  const waiting = await openPage(owner.failingAt);
  expect(waiting.above).not.toContain("on its way");
  expect(waiting.rows[0]?.short).toContain("Email on its way");
  expect(waiting.rows[0]?.opened).toContain("The email is on its way.");
  expect(waiting.text).not.toContain("Not emailed");

  resend.answer = undefined;
  await lookForMessagesAt(owner.failingAt + MINUTE);
  const sent = await openPage(owner.failingAt + MINUTE);
  expect(sent.rows).toHaveLength(1);
  expect(sent.text).not.toContain("on its way");
}, 30_000);
