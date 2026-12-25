import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { addApp } from "database/account";
import { findApp } from "database/app";
import { pauseApp, resumeApp } from "database/controls";
import { findEventPanel } from "database/event-panel";
import { findHome } from "database/home";
import {
  findCodeLine,
  findRepositories,
  linkRepository,
  tellCode,
  unlinkRepository,
} from "database/merge";
import { openQueue } from "database/open-queue";
import { findOutagePanel } from "database/outage-panel";
import { afterAll, afterEach, expect, test, vi } from "vitest";
import {
  apps,
  pool,
  prisma,
  resend,
  runWorker,
  sendTo,
  until,
} from "./event-path.ts";
import { lookForMessagesAt } from "./look-for-messages.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

// As the dashboard has it.
const queue = openQueue(pool, "pgboss");
afterAll(() => queue.stop());

afterEach(() => {
  vi.useRealTimers();
});

const newHash = () => randomBytes(20).toString("hex");

const GITHUB_IDS: Record<string, number> = {
  "riya-shop/orders": 900_000_001,
  "riya-shop/analytics": 900_000_002,
};

/** The body of GitHub's `push` event, with the fields its schema `webhook-push` requires. */
function pushBody({
  repository = "riya-shop/orders",
  mainBranch = "main",
  author = "arjun-dev",
  message = "fix refund rounding",
} = {}) {
  const person = { name: author, email: `${author}@example.com` };
  const commit = {
    id: newHash(),
    tree_id: newHash(),
    distinct: true,
    message,
    timestamp: "2026-12-24T01:58:00+05:30",
    url: `https://github.com/${repository}/commit/1`,
    author: person,
    committer: person,
  };
  return {
    ref: `refs/heads/${mainBranch}`,
    before: newHash(),
    after: commit.id,
    created: false,
    deleted: false,
    forced: false,
    base_ref: null,
    compare: `https://github.com/${repository}/compare/1...2`,
    commits: [commit],
    head_commit: commit,
    repository: {
      id: GITHUB_IDS[repository] ?? 900_000_003,
      name: repository.split("/")[1],
      full_name: repository,
      private: true,
      default_branch: mainBranch,
    },
    pusher: person,
  };
}

/** The headers GitHub sends with an event. */
const headersOf = (type: string, body: string, id: string = randomUUID()) => ({
  "Content-Type": "application/json",
  "X-GitHub-Event": type,
  "X-GitHub-Delivery": id,
  "X-Hub-Signature-256": signatureOf(body),
});
const signatureOf = (body: string | Buffer) =>
  `sha256=${createHmac("sha256", "It's a Secret to Everybody").update(body).digest("hex")}`;

type Post = Awaited<ReturnType<typeof sendTo>>["post"];

function postEvent(post: Post, body: unknown, type = "push", id?: string) {
  const text = JSON.stringify(body);
  return post(text, headersOf(type, text, id));
}

const repositoriesOf = async (accountId: string) =>
  (await findRepositories(prisma, accountId)).map(({ fullName }) => fullName);

/** GitHub tells about the repository for the first time. */
const hearOf = (post: Post, repository = pushBody().repository) =>
  postEvent(post, { zen: "Design for failure.", repository }, "ping");

/** An app that gets the events of GitHub and has started failing. */
async function failingApp() {
  const app = apps.add();
  app.switch = "failing";
  const { accountId, post, events, outagesOf, messages, finished } =
    await sendTo([app.url], "github");
  const worker = await runWorker();
  for (let sent = 0; sent < 3; sent += 1) await post();
  await until(async () => (await outagesOf(app.url)).open !== null);
  await worker.stop();
  const { open: outage } = await outagesOf(app.url);
  if (!outage) throw new Error("There is no outage");
  return {
    app,
    accountId,
    appId: outage.appId,
    outage,
    finished,
    events,
    post,
    messages,
    codeLine: () => findCodeLine(prisma, accountId, outage.id, "failingSince"),
    link: async (fullName = "riya-shop/orders") => {
      const repository = (await findRepositories(prisma, accountId)).find(
        (one) => one.fullName === fullName,
      );
      if (!repository) throw new Error(`${fullName} cannot be picked`);
      await linkRepository(prisma, accountId, outage.appId, repository.id);
    },
    /** Moves the clock of the receiver, which runs in this process, to so long before the outage started. */
    moveClockTo: (msBefore: number) => {
      vi.useFakeTimers({
        toFake: ["Date"],
        now: outage.startedAt.getTime() - msBefore,
      });
    },
  };
}

test("a merge 2 minutes before the outage is shown with its message and author as soon as the app is linked", async () => {
  const { post, codeLine, link, moveClockTo } = await failingApp();
  moveClockTo(2 * MINUTE_MS);
  await postEvent(post, pushBody());

  expect(await codeLine()).toEqual({
    ...FORMS.not_linked,
    repositories: [
      { id: expect.any(String) as string, fullName: "riya-shop/orders" },
    ],
  });
  await link();
  expect(await codeLine()).toEqual({
    form: "may_be_related",
    line: "Code merged 2 minutes before this started: 'fix refund rounding' by arjun-dev. It may be related.",
    earlier: [],
  });
});

const FORMS = {
  none: {
    form: "none",
    line: "No code merged in the 24 hours before this.",
    earlier: [],
  },
  not_linked: {
    form: "not_linked",
    line: "Link this app to its code to see what shipped before this",
    earlier: [],
  },
};

test("only a push to the main branch is a merge", async () => {
  const { post, codeLine, link, moveClockTo } = await failingApp();
  moveClockTo(3 * DAY_MS);
  await hearOf(post);
  moveClockTo(5 * MINUTE_MS);
  const push = pushBody({ mainBranch: "trunk" });
  await postEvent(post, { ...push, ref: "refs/heads/main" });
  await postEvent(post, { ...push, ref: "refs/heads/fix/trunk" });
  await postEvent(post, { ...push, ref: "refs/tags/trunk" });
  await postEvent(post, { ...push, ref: "trunk" });
  await postEvent(post, { ...push, deleted: true, head_commit: null });
  await postEvent(post, push, "workflow_run");
  await link();
  expect(await codeLine()).toEqual(FORMS.none);

  await postEvent(post, push);
  expect(await codeLine()).toMatchObject({ form: "may_be_related" });

  // The owner has changed the main branch on GitHub since the repository was saved.
  moveClockTo(MINUTE_MS);
  await postEvent(post, pushBody({ mainBranch: "main", message: "renamed" }));
  expect((await codeLine())?.line).toContain(
    "1 minute before this started: 'renamed'",
  );
});

test("a push with no commit, or with an empty message, is a merge that names only its author", async () => {
  const { post, codeLine, link, moveClockTo } = await failingApp();
  moveClockTo(3 * MINUTE_MS);
  await postEvent(post, { ...pushBody(), head_commit: null });
  moveClockTo(2 * MINUTE_MS);
  await postEvent(post, pushBody({ author: "meera", message: "" }));
  await link();
  expect(await codeLine()).toEqual({
    form: "may_be_related",
    line: "Code merged 2 minutes before this started by meera. It may be related.",
    earlier: ["Earlier: by arjun-dev, 3 minutes before."],
  });
});

test("a GitHub event of an unexpected shape is saved and passed on like any other, with no repository", async () => {
  const { accountId, post, events } = await sendTo([apps.add().url], "github");
  const push = pushBody();
  const bodies = [
    "not JSON",
    "null",
    "[]",
    '"riya-shop/orders"',
    ...[
      { ...push, repository: undefined },
      { ...push, repository: null },
      { ...push, repository: "riya-shop/orders" },
      { ...push, repository: { ...push.repository, id: undefined } },
      { ...push, repository: { ...push.repository, id: "900000001" } },
      { ...push, repository: { ...push.repository, id: 1.5 } },
      { ...push, repository: { ...push.repository, id: 1e300 } },
      { ...push, repository: { ...push.repository, full_name: 7 } },
      {
        ...push,
        repository: { ...push.repository, default_branch: undefined },
      },
      { ...push, repository: { ...push.repository, full_name: "" } },
      { ...push, repository: { ...push.repository, full_name: "a\0b" } },
      {
        ...push,
        repository: {
          ...push.repository,
          full_name: randomBytes(5_000).toString("hex"),
        },
      },
      {
        ...push,
        repository: {
          ...push.repository,
          default_branch: "m".repeat(5_000),
        },
      },
    ].map((body) => JSON.stringify(body)),
  ];
  for (const body of bodies) await post(body, headersOf("push", body));

  const saved = await events();
  expect(saved).toHaveLength(bodies.length);
  for (const event of saved) expect(event.deliveries).toHaveLength(1);
  expect(await repositoriesOf(accountId)).toEqual([]);
});

test("a push whose other fields have an unexpected shape is saved, and what can be read of it is shown", async () => {
  const { post, codeLine, link, moveClockTo, events } = await failingApp();
  moveClockTo(3 * DAY_MS);
  await hearOf(post);
  const before = (await events()).length;
  moveClockTo(9 * MINUTE_MS);
  const push = pushBody();
  await postEvent(post, { ...push, pusher: undefined });
  await postEvent(post, { ...push, pusher: { name: ["arjun-dev"] } });
  await postEvent(post, { ...push, pusher: { name: "a".repeat(100_000) } });
  await postEvent(post, { ...push, ref: 7 });
  await link();
  expect(await codeLine()).toEqual(FORMS.none);

  await postEvent(post, { ...push, head_commit: { message: 7 } });
  await postEvent(post, { ...push, head_commit: "fix" });
  await postEvent(post, pushBody({ message: "half \ud83d" }));
  await postEvent(post, pushBody(), "push", "1".repeat(6_000));
  expect(await codeLine()).toMatchObject({ form: "may_be_related" });
  moveClockTo(MINUTE_MS);
  const long = "x".repeat(1_000_000);
  await postEvent(post, pushBody({ message: long }));
  expect(await prisma.merge.count({ where: { message: long } })).toBe(1);
  const line = (await codeLine())?.line ?? "";
  expect(line).toBe(
    `Code merged 1 minute before this started: '${"x".repeat(100)}…' by arjun-dev. It may be related.`,
  );
  expect(await events()).toHaveLength(before + 9);
});

test("a push that GitHub sends as a form is a merge like any other, and the app gets the form unchanged", async () => {
  const {
    app,
    accountId,
    appId,
    post,
    events,
    codeLine,
    link,
    moveClockTo,
    finished,
  } = await failingApp();
  moveClockTo(2 * MINUTE_MS);
  const push = pushBody({ message: "fix 100% of refunds & tax + ₹ rounding" });
  const form = new URLSearchParams({
    payload: JSON.stringify(push),
  }).toString();
  await post(form, {
    ...headersOf("push", form),
    "Content-Type": "application/x-www-form-urlencoded",
  });
  await link();
  expect(await codeLine()).toMatchObject({
    line: "Code merged 2 minutes before this started: 'fix 100% of refunds & tax + ₹ rounding' by arjun-dev. It may be related.",
  });

  const event = (await events()).find(({ type }) => type === "push");
  const panel = await findEventPanel(
    prisma,
    accountId,
    event?.id ?? "",
    "Asia/Kolkata",
  );
  expect(panel).toMatchObject({
    title: "Code merged into main: 'fix 100% of refunds & tax + ₹ rounding'",
    customer: "riya-shop/orders",
  });
  expect(JSON.parse(panel?.payload ?? "")).toEqual(push);

  vi.useRealTimers();
  app.switch = "working";
  await pauseApp(prisma, queue, accountId, appId);
  await resumeApp(prisma, queue, accountId, appId);
  await runWorker();
  await finished();
  const received = app.requests.find(
    ({ headers }) => headers["x-github-event"] === "push",
  );
  expect(received?.body.toString()).toBe(form);
  expect(received?.headers).toMatchObject({
    "content-type": "application/x-www-form-urlencoded",
    "x-hub-signature-256": signatureOf(received?.body ?? ""),
  });
}, 30_000);

test("the event, its deliveries, the repository and the merge are saved together or not at all", async () => {
  const { accountId, post, events } = await sendTo([apps.add().url], "github");
  await pool.query(
    "create function refuse() returns trigger language plpgsql as $$ begin raise 'refused'; end $$",
  );
  try {
    for (const table of ['"Merge"', '"Delivery"', "pgboss.job"]) {
      await pool.query(
        `create trigger refuse before insert on ${table} for each row execute function refuse()`,
      );
      await expect(postEvent(post, pushBody())).rejects.toThrow("503");
      expect(await events()).toEqual([]);
      expect(await repositoriesOf(accountId)).toEqual([]);
      await pool.query(`drop trigger refuse on ${table}`);
    }
  } finally {
    await pool.query("drop function refuse cascade");
  }
  await postEvent(post, pushBody());
  expect(await events()).toHaveLength(1);
  expect(await repositoriesOf(accountId)).toEqual(["riya-shop/orders"]);
});

test("the same GitHub event sent again is one merge, at the time it first came", async () => {
  const { post, codeLine, link, moveClockTo, events } = await failingApp();
  const before = (await events()).length;
  const push = pushBody();
  const id = randomUUID();
  moveClockTo(20 * MINUTE_MS);
  await Promise.all(
    Array.from({ length: 5 }, () => postEvent(post, push, "push", id)),
  );
  moveClockTo(MINUTE_MS);
  await postEvent(post, push, "push", id);
  await link();
  expect(await codeLine()).toMatchObject({
    line: "Code merged 20 minutes before this started: 'fix refund rounding' by arjun-dev. It may be related.",
    earlier: [],
  });
  expect(await events()).toHaveLength(before + 6);
});

test("accounts do not share a repository of the same name, and cannot link or read each other's", async () => {
  const riya = await failingApp();
  const other = await sendTo([apps.add().url], "github");
  riya.moveClockTo(2 * MINUTE_MS);
  await postEvent(other.post, pushBody({ author: "someone-else" }));
  expect(await repositoriesOf(riya.accountId)).toEqual([]);
  const [theirs] = await findRepositories(prisma, other.accountId);
  if (!theirs) throw new Error("There is no repository");

  await expect(
    linkRepository(prisma, riya.accountId, riya.appId, theirs.id),
  ).rejects.toThrow();
  expect(await riya.codeLine()).toEqual({
    ...FORMS.not_linked,
    repositories: [],
  });

  riya.moveClockTo(3 * DAY_MS);
  await hearOf(riya.post);
  await riya.link();
  expect(await riya.codeLine()).toEqual(FORMS.none);
  const [hers] = await findRepositories(prisma, riya.accountId);
  expect(hers?.id).not.toBe(theirs.id);

  await expect(
    linkRepository(prisma, other.accountId, riya.appId, theirs.id),
  ).rejects.toThrow();
  await expect(
    unlinkRepository(prisma, other.accountId, riya.appId),
  ).rejects.toThrow();
  expect(await riya.codeLine()).toEqual(FORMS.none);
  expect(
    await findCodeLine(prisma, other.accountId, riya.outage.id, "failingSince"),
  ).toBeNull();
});

test("an app has one repository, which can be changed and removed, and several apps can share one", async () => {
  const { accountId, appId, post, codeLine, link, moveClockTo } =
    await failingApp();
  const analytics = await addApp(prisma, {
    accountId,
    name: "Analytics",
    url: apps.add().url,
  });
  moveClockTo(2 * MINUTE_MS);
  await postEvent(post, pushBody());
  await postEvent(
    post,
    pushBody({ repository: "riya-shop/analytics", message: "add a chart" }),
  );
  const linked = async (id: string) =>
    (await findApp(prisma, accountId, id))?.repositoryId;
  const [charts, orders] = await findRepositories(prisma, accountId);

  await link("riya-shop/orders");
  await linkRepository(prisma, accountId, analytics.id, orders?.id ?? "");
  expect([await linked(appId), await linked(analytics.id)]).toEqual([
    orders?.id,
    orders?.id,
  ]);

  await link("riya-shop/analytics");
  expect((await codeLine())?.line).toContain("'add a chart'");
  expect([await linked(appId), await linked(analytics.id)]).toEqual([
    charts?.id,
    orders?.id,
  ]);

  await unlinkRepository(prisma, accountId, appId);
  expect(await codeLine()).toMatchObject(FORMS.not_linked);
  expect(await linked(analytics.id)).toBe(orders?.id);
});

test("the time rule holds to the millisecond, counted back from the first failed try of the outage", async () => {
  const { post, codeLine, link, moveClockTo, outage, events } =
    await failingApp();
  const [first] = await events();
  expect(outage.startedAt).toEqual(first?.deliveries[0]?.tries[0]?.startedAt);

  moveClockTo(3 * DAY_MS);
  await hearOf(post);
  await link();
  const mergedAt = async (msBefore: number) => {
    moveClockTo(msBefore);
    await postEvent(post, pushBody());
    return codeLine();
  };
  expect(await mergedAt(-1)).toEqual(FORMS.none);
  expect(await mergedAt(24 * HOUR_MS + 1)).toEqual(FORMS.none);
  expect(await mergedAt(24 * HOUR_MS)).toEqual({
    form: "last",
    line: "Last code merged: 24 hours before this started.",
    earlier: [],
  });
  expect(await mergedAt(6 * HOUR_MS)).toEqual({
    form: "last",
    line: "Last code merged: 6 hours before this started.",
    earlier: [],
  });
  expect(await mergedAt(30 * MINUTE_MS + 1)).toEqual({
    form: "last",
    line: "Last code merged: 30 minutes before this started.",
    earlier: [],
  });
  expect(await mergedAt(30 * MINUTE_MS)).toEqual({
    form: "may_be_related",
    line: "Code merged 30 minutes before this started: 'fix refund rounding' by arjun-dev. It may be related.",
    earlier: [],
  });
  expect(await mergedAt(0)).toMatchObject({
    line: "Code merged less than a minute before this started: 'fix refund rounding' by arjun-dev. It may be related.",
  });
});

test("when GitHub told us about the repository only shortly before, or after, the line does not say that nothing was merged", async () => {
  const { post, codeLine, link, moveClockTo } = await failingApp();
  const { repository } = pushBody({ repository: "riya-shop/analytics" });
  moveClockTo(3 * HOUR_MS);
  await hearOf(post, repository);
  moveClockTo(-10 * MINUTE_MS);
  await hearOf(post);

  await link("riya-shop/orders");
  expect(await codeLine()).toEqual({
    form: "not_known",
    line: "GitHub first told us about this repository after this started, so we don't know what was merged before.",
    earlier: [],
  });
  await link("riya-shop/analytics");
  expect(await codeLine()).toEqual({
    form: "not_known",
    line: "GitHub first told us about this repository 3 hours before this started. No code was merged in between.",
    earlier: [],
  });
});

test("a repository that is renamed on GitHub stays the one the app is linked to, also when another one takes its old name", async () => {
  const { accountId, post, codeLine, link, moveClockTo } = await failingApp();
  moveClockTo(3 * DAY_MS);
  await hearOf(post);
  await link();
  const { repository } = pushBody();
  const renamed = { ...repository, full_name: "riya-shop/orders-api" };
  moveClockTo(5 * MINUTE_MS);
  await postEvent(post, { ...pushBody(), repository: renamed });
  expect(await repositoriesOf(accountId)).toEqual(["riya-shop/orders-api"]);
  expect(await codeLine()).toMatchObject({ form: "may_be_related" });

  moveClockTo(MINUTE_MS);
  await postEvent(post, {
    ...pushBody({ message: "another one" }),
    repository: { ...repository, id: 900_000_009 },
  });
  expect(await repositoriesOf(accountId)).toEqual([
    "riya-shop/orders",
    "riya-shop/orders-api",
  ]);
  expect((await codeLine())?.line).toContain("5 minutes before this started");
});

test("no two repositories of an account have one name, also before the renamed one has sent an event", async () => {
  const { accountId, post, codeLine, link, moveClockTo } = await failingApp();
  moveClockTo(5 * MINUTE_MS);
  const push = pushBody();
  await postEvent(post, push);
  await link();
  const another = { ...push.repository, id: 900_000_009 };
  await Promise.all(
    Array.from({ length: 5 }, () =>
      postEvent(post, { ...pushBody(), repository: another }),
    ),
  );
  expect(await repositoriesOf(accountId)).toEqual([
    "riya-shop/orders",
    "riya-shop/orders (old, GitHub ID 900000001)",
  ]);
  expect(await codeLine()).toMatchObject({ earlier: [] });

  await hearOf(post, { ...push.repository, full_name: "riya-shop/orders-api" });
  expect(await repositoriesOf(accountId)).toEqual([
    "riya-shop/orders",
    "riya-shop/orders-api",
  ]);
  expect(await codeLine()).toMatchObject({ earlier: [] });
});

test("when an app fails again after a Resume, Home and the message count from then, and the outage's panel from its start", async () => {
  const { accountId, appId, outage, post, link, moveClockTo, messages } =
    await failingApp();
  moveClockTo(2 * MINUTE_MS);
  await postEvent(post, pushBody({ message: "before the outage" }));
  await link();
  vi.useRealTimers();
  await pauseApp(prisma, queue, accountId, appId);
  await resumeApp(prisma, queue, accountId, appId);
  await postEvent(post, pushBody({ message: "after the Resume" }));
  const read = () =>
    prisma.outage.findUniqueOrThrow({ where: { id: outage.id } });
  const worker = await runWorker();
  await until(async () => (await read()).failingSince > outage.startedAt);
  await worker.stop();
  const { failingSince, endedAt } = await read();
  expect(endedAt).toBeNull();

  const line =
    "Code merged less than a minute before this started: 'after the Resume' by arjun-dev. It may be related.";
  expect(
    (await findHome(prisma, accountId, "Asia/Kolkata")).happeningNow,
  ).toMatchObject([{ kind: "failing", code: { line } }]);
  const panel = await findOutagePanel(
    prisma,
    accountId,
    outage.id,
    "Asia/Kolkata",
    50,
  );
  expect(panel?.code?.line).toBe(
    "Code merged 2 minutes before this started: 'before the outage' by arjun-dev. It may be related.",
  );
  await lookForMessagesAt(failingSince.getTime() + HOUR_MS);
  const [failing] = await messages();
  expect(failing?.kind).toBe("failing");
  expect(failing?.body).toContain(line);
}, 30_000);

test("of 4 merges in the 30 minutes before, the newest 3 are shown", async () => {
  const { post, codeLine, link, moveClockTo } = await failingApp();
  for (const minutes of [2, 25, 9, 14]) {
    moveClockTo(minutes * MINUTE_MS);
    await postEvent(post, pushBody({ message: `change ${String(minutes)}` }));
  }
  await link();
  expect(await codeLine()).toEqual({
    form: "may_be_related",
    line: "Code merged 2 minutes before this started: 'change 2' by arjun-dev. It may be related.",
    earlier: [
      "Earlier: 'change 9' by arjun-dev, 9 minutes before.",
      "Earlier: 'change 14' by arjun-dev, 14 minutes before.",
    ],
  });
});

test("Home shows the newest merge and the outage's panel the newest 3, or the repositories to pick from", async () => {
  const { accountId, outage, post, link, moveClockTo } = await failingApp();
  for (const minutes of [25, 14, 9, 2]) {
    moveClockTo(minutes * MINUTE_MS);
    await postEvent(post, pushBody({ message: `change ${String(minutes)}` }));
  }
  vi.useRealTimers();
  const home = () => findHome(prisma, accountId, "Asia/Kolkata");
  const panel = () =>
    findOutagePanel(prisma, accountId, outage.id, "Asia/Kolkata", 50);

  const code = {
    ...FORMS.not_linked,
    repositories: await findRepositories(prisma, accountId),
  };
  expect(code.repositories).toHaveLength(1);
  expect((await home()).happeningNow).toMatchObject([
    { kind: "failing", code },
  ]);
  expect(await panel()).toMatchObject({ code });

  await link();
  const line =
    "Code merged 2 minutes before this started: 'change 2' by arjun-dev. It may be related.";
  expect((await home()).happeningNow).toMatchObject([
    { kind: "failing", outageId: outage.id, code: { line } },
  ]);
  expect((await panel())?.code).toEqual({
    form: "may_be_related",
    line,
    earlier: [
      "Earlier: 'change 9' by arjun-dev, 9 minutes before.",
      "Earlier: 'change 14' by arjun-dev, 14 minutes before.",
    ],
  });
});

test.each([
  ["a linked app", "2 minutes before", 2 * MINUTE_MS, "tells it"],
  ["a linked app", "30 minutes before", 30 * MINUTE_MS, "tells it"],
  ["a linked app", "31 minutes before", 31 * MINUTE_MS, "stays as it was"],
  ["a linked app", "2 days before", 48 * HOUR_MS, "stays as it was"],
  ["an unlinked app", "2 minutes before", 2 * MINUTE_MS, "stays as it was"],
])(
  "the failing message of %s with a merge %s (%i ms) %s",
  async (app, when, msBefore, what) => {
    const isTold = what === "tells it";
    const { post, link, moveClockTo, outage, messages } = await failingApp();
    moveClockTo(msBefore);
    await postEvent(post, pushBody({ message: "don't round <b>refunds</b>" }));
    if (app === "a linked app") await link();
    vi.useRealTimers();
    await lookForMessagesAt(outage.startedAt.getTime() + HOUR_MS);

    const [failing, ...others] = await messages();
    expect(failing?.kind).toBe("failing");
    expect(others).toEqual([]);
    const line = `Code merged ${when} this started: 'don't round <b>refunds</b>' by arjun-dev. It may be related.`;
    const paragraphs = failing?.body.split("\n\n") ?? [];
    expect(paragraphs[1]?.split("\n")).toEqual([
      expect.stringMatching(/^\d events are waiting: \d from GitHub\.$/),
      expect.stringMatching(/^Last reply from the app: 500 /),
      ...(isTold ? [line] : []),
    ]);
    expect(paragraphs[2]).toMatch(/^We are still trying every /);

    const [ask] = resend.asks;
    if (!ask) throw new Error("No email was sent");
    const { text, html } = ask.email;
    expect(text.includes(line)).toBe(isTold);
    expect(html.includes("by arjun-dev. It may be related.")).toBe(isTold);
    expect(html).not.toContain("<b>refunds");
  },
);

const START = new Date("2026-12-24T02:00:00Z");
/** The words for these merges into a repository that we have known for long, or only since so long before the start. */
const tell = (merges: Parameters<typeof merged>[], knownForMs = 3 * DAY_MS) =>
  tellCode(START, {
    firstSeenAt: new Date(START.getTime() - knownForMs),
    merges: merges.map((merge) => merged(...merge)),
  });
const merged = (msBefore: number, message = "fix", author = "arjun-dev") => ({
  receivedAt: new Date(START.getTime() - msBefore),
  message,
  author,
});

test.each([
  [
    0,
    "Code merged less than a minute before this started: 'fix' by arjun-dev. It may be related.",
  ],
  [
    MINUTE_MS - 1,
    "Code merged less than a minute before this started: 'fix' by arjun-dev. It may be related.",
  ],
  [
    MINUTE_MS,
    "Code merged 1 minute before this started: 'fix' by arjun-dev. It may be related.",
  ],
  [
    2 * MINUTE_MS - 1,
    "Code merged 1 minute before this started: 'fix' by arjun-dev. It may be related.",
  ],
  [
    2 * MINUTE_MS,
    "Code merged 2 minutes before this started: 'fix' by arjun-dev. It may be related.",
  ],
  [
    30 * MINUTE_MS,
    "Code merged 30 minutes before this started: 'fix' by arjun-dev. It may be related.",
  ],
  [30 * MINUTE_MS + 1, "Last code merged: 30 minutes before this started."],
  [HOUR_MS - 1, "Last code merged: 59 minutes before this started."],
  [HOUR_MS, "Last code merged: 1 hour before this started."],
  [2 * HOUR_MS - 1, "Last code merged: 1 hour before this started."],
  [6 * HOUR_MS, "Last code merged: 6 hours before this started."],
  [24 * HOUR_MS, "Last code merged: 24 hours before this started."],
])("a merge %i ms before reads: %s", (msBefore, line) => {
  expect(tell([[msBefore]])).toMatchObject({
    line,
    earlier: [],
  });
});

test.each([
  ["fix refund rounding", "started: 'fix refund rounding' by"],
  [
    "\n  fix refund rounding (#12)\r\n\r\nThe cents were lost.",
    "started: 'fix refund rounding (#12)' by",
  ],
  ["", "started by"],
  [" \n ", "started by"],
  ["x".repeat(100), `started: '${"x".repeat(100)}' by`],
  ["😀".repeat(101), `started: '${"😀".repeat(100)}…' by`],
  ["<b>it's</b>", "started: '<b>it's</b>' by"],
])("a merge with the message %j reads: %s", (message, words) => {
  expect(tell([[2 * MINUTE_MS, message]]).line).toBe(
    `Code merged 2 minutes before this ${words} arjun-dev. It may be related.`,
  );
});

test.each([
  [DAY_MS + 1, "No code merged in the 24 hours before this."],
  [DAY_MS, "No code merged in the 24 hours before this."],
  [
    DAY_MS - 1,
    "GitHub first told us about this repository 23 hours before this started. No code was merged in between.",
  ],
  [
    0,
    "GitHub first told us about this repository less than a minute before this started. No code was merged in between.",
  ],
  [
    -1,
    "GitHub first told us about this repository after this started, so we don't know what was merged before.",
  ],
])(
  "no merge in a repository known since %i ms before reads: %s",
  (knownForMs, line) => {
    expect(tell([], knownForMs)).toMatchObject({ line, earlier: [] });
  },
);

test("only the merges of the 30 minutes before are told after the newest one", () => {
  const half = 30 * MINUTE_MS;
  expect(
    tell([
      [MINUTE_MS, "third"],
      [half, "", "meera"],
      [half + 1, "first"],
    ]).earlier,
  ).toEqual(["Earlier: by meera, 30 minutes before."]);
  expect(tell([[half + 1], [2 * HOUR_MS]]).earlier).toEqual([]);
});

test("a repository can be picked from its first GitHub event of any type, once", async () => {
  const { accountId, post } = await sendTo([apps.add().url], "github");
  expect(await repositoriesOf(accountId)).toEqual([]);

  const { repository } = pushBody();
  await postEvent(post, { zen: "Design for failure.", repository }, "ping");
  expect(await repositoriesOf(accountId)).toEqual(["riya-shop/orders"]);

  await postEvent(post, pushBody());
  await postEvent(post, pushBody({ repository: "riya-shop/analytics" }));
  expect(await repositoriesOf(accountId)).toEqual([
    "riya-shop/analytics",
    "riya-shop/orders",
  ]);
});
