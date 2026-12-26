import { rules } from "database/rules";
import type { ReactNode } from "react";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { apps, pool, resend, runWorker, sendTo, until } from "./event-path.ts";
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

// Not a plain import: the types of the dashboard are checked with its own settings, not with those of the tests.
const { renderToStaticMarkup } = await vi.importActual<{
  renderToStaticMarkup: (page: ReactNode) => string;
}>("../dashboard/node_modules/react-dom/server.js");

const MINUTE = 60_000;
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
  });
  const failingAt = Date.now() + 31 * MINUTE;
  const workingAt = failingAt + 2 * MINUTE;
  const isOpen = async () => (await account.outagesOf(app.url)).open !== null;
  return {
    ...account,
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

test("the row of a stuck event shows the last reply and links to the app's stuck events", async () => {
  const app = apps.add();
  app.answer = () => ({ status: 422, body: "No such order." });
  const owner = await sendTo([app.url]);
  login.accountId = owner.accountId;
  await runWorker({ secondsBetweenTries: [] });
  await owner.post();
  await owner.finished();
  await lookForMessagesAt(Date.now());

  const { text, rows } = await openPage();
  const [message] = await owner.messages();
  expect(rows).toHaveLength(1);
  expect(rows[0]?.short).toMatch(
    /Stuck.*1 event to Orders app is stuck.*422 Unprocessable Entity, No such order\./,
  );
  expect(rows[0]?.links).toEqual([
    `/events?state=stuck&app=${message?.app.id ?? ""}`,
  ]);
  expect(rows[0]?.opened).toContain(message?.body.replaceAll("\n\n", ""));
  expect(text).not.toContain("Not emailed");
}, 30_000);
