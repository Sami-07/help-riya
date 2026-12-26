import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { saveTimeZone } from "database/account";
import { findApp } from "database/app";
import {
  pauseApp,
  resumeApp,
  tryAppNow,
  turnRouteOff,
  updateApp,
} from "database/controls";
import { findEvents } from "database/events";
import { findHome } from "database/home";
import { findHomeTable } from "database/home-table";
import { findFailingMessage, findMessages } from "database/message";
import { openQueue } from "database/open-queue";
import { resendDeliveries } from "database/resend";
import type { rules } from "database/rules";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import {
  filtersOf,
  readEventsAddress,
} from "../dashboard/lib/events-address.ts";
import { splitAtLinks } from "../dashboard/lib/message-links.ts";
import {
  apps,
  databaseUrl,
  pool,
  prisma,
  resend,
  runWorker,
  sendTo,
  until,
} from "./event-path.ts";
import { PLAYED_API_KEY } from "./play-resend.ts";
import { NO_RESEND, startWorker } from "./start-worker.ts";

// As the dashboard has it.
const queue = openQueue(pool, "pgboss");
afterAll(() => queue.stop());

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Runs something while the clock of this process stands at another time. */
async function at<Result>(time: number, run: () => Promise<Result>) {
  vi.useFakeTimers({ toFake: ["Date"], now: time });
  try {
    return await run();
  } finally {
    vi.useRealTimers();
  }
}

/** The worker's own look for due messages, with the real numbers of the rules. */
async function look() {
  vi.stubEnv("RESEND_API_KEY", PLAYED_API_KEY);
  vi.stubEnv("RESEND_BASE_URL", resend.url);
  vi.stubEnv("DASHBOARD_URL", "https://catchup.test");
  const { lookForMessages } = await import("worker/messages");
  await lookForMessages(prisma);
}
afterAll(() => vi.unstubAllEnvs());

/** An account in India with one app, and what its owner can read and press. */
async function openAccount(
  url: string,
  minutesBeforeFailingMessage = 1,
  hasRealInbox = true,
) {
  const account = await sendTo([url], "stripe", hasRealInbox);
  const { accountId } = account;
  await saveTimeZone(prisma, accountId, "Asia/Kolkata");
  const { id: appId } = await prisma.app.findFirstOrThrow({
    where: { accountId },
  });
  const change = (settings: Parameters<typeof updateApp>[3]) =>
    updateApp(prisma, accountId, appId, settings);
  await change({ minutesBeforeFailingMessage });
  const page = async () => {
    const app = await findApp(prisma, accountId, appId);
    if (!app) throw new Error("There is no app");
    return app;
  };
  const press = [prisma, queue, accountId, appId] as const;
  const outage = async () => {
    const [newest] = (await account.outagesOf(url)).last24Hours;
    if (!newest) throw new Error("There is no outage");
    return newest;
  };
  return {
    ...account,
    appId,
    page,
    change,
    outage,
    /** Re-sends the event with this body, and waits until it is delivered. */
    resend: async (body: string) => {
      const event = { accountId, body: Buffer.from(body) };
      const { id } = await prisma.delivery.findFirstOrThrow({
        where: { appId, event },
      });
      await resendDeliveries(prisma, queue, accountId, [id]);
      await until(async () => {
        const again = await prisma.delivery.count({
          where: { id, state: "delivered", resentAt: { isEmpty: false } },
        });
        return again === 1;
      });
    },
    pause: () => pauseApp(...press),
    resume: () => resumeApp(...press),
    tryNow: () => tryAppNow(...press),
    untick: async (sender: string) => {
      const route = (await page()).routes.find(
        (one) => one.sender.name === sender,
      );
      await turnRouteOff(...press, route?.senderId ?? "");
    },
    failingMessage: () => findFailingMessage(prisma, accountId, appId),
    /** Waits until this many routes of the app are paused by us and hold this many events, and says since when. */
    failing: async (events = 1, routes = 1) => {
      await until(
        async () =>
          (await page()).routes.filter(({ state }) => state === "paused")
            .length === routes && (await outage()).waiting === events,
      );
      return Number((await outage()).pausedAt);
    },
    isOver: () =>
      until(async () => (await account.outagesOf(url)).open === null),
    /** The subjects without their label, the oldest first. */
    told: async () => (await account.messages()).map(withoutLabel).toReversed(),
    /** Looks for due messages at this time, and says what the owner is told by that. */
    lookAt: async (time: number) => {
      const before = new Set((await account.messages()).map(({ id }) => id));
      await at(time, look);
      return (await account.messages())
        .filter(({ id }) => !before.has(id))
        .map(withoutLabel);
    },
    lastMessage: async () => {
      const [message] = await account.messages();
      if (!message) throw new Error("There is no message");
      return message;
    },
  };
}

const withoutLabel = ({ subject }: { subject: string }) =>
  subject.replace(/^\[(Action needed|Resolved)\] /, "");

const FAILING = "Orders app is failing. 1 event is waiting";
const STILL_FAILING = "Orders app is still failing";
const STOPPED = "Orders app has failed for 3 days and we have stopped trying";
const WORKING_AGAIN = "Orders app is working again. 1 event delivered";
const PAUSED = "You paused Orders app and it is still paused";

const DAYS = "Sunday Monday Tuesday Wednesday Thursday Friday Saturday".split(
  " ",
);

/** The time on a clock in India, 5 and a half hours ahead of UTC, with the day in front when `now` is another day. */
function inIndia(time: number, now: number) {
  const [then, today] = [time, now].map(
    (moment) => new Date(moment + 5.5 * HOUR),
  );
  if (!then || !today) throw new Error("There is no time");
  const clock = then.toISOString().slice(11, 16);
  const isToday =
    then.toISOString().slice(0, 10) === today.toISOString().slice(0, 10);
  return isToday ? clock : `${String(DAYS[then.getUTCDay()])} ${clock}`;
}

/** The app began to fail this much earlier than it did. */
const beginEarlier = (appId: string, ms: number) =>
  pool.query(
    `with outage as (
       update "Outage" set "startedAt" = "startedAt" - $2 * interval '1 ms',
         "pausedAt" = "pausedAt" - $2 * interval '1 ms', "waitsFrom" = "waitsFrom" - $2 * interval '1 ms'
       where "appId" = $1 and "endedAt" is null)
     update "Route" set "pausedAt" = "pausedAt" - $2 * interval '1 ms' where "appId" = $1`,
    [appId, ms],
  );

/** 3 days go by for the checks of the app, and the next one is the last. */
async function stopChecking(owner: Awaited<ReturnType<typeof openAccount>>) {
  await pool.query(
    `update "Route" set "pausedAt" = "pausedAt" - interval '3 days' where "appId" = $1`,
    [owner.appId],
  );
  await until(async () =>
    (await owner.page()).routes.every(
      ({ checkingStoppedAt }) => checkingStoppedAt !== null,
    ),
  );
}

// These run the schedule of the real worker. A minute of the owner's wait takes 2 seconds, and it looks every second.
const WAIT_MS = 2_000;
const SHORT = {
  secondsBetweenTries: [0, 0, 0, 0],
  secondsBetweenChecks: 1,
  secondsPerMinuteOfWait: 2,
  secondsBetweenLooksForMessages: 1,
} satisfies Partial<typeof rules>;
// Nothing is on its way when a worker is killed, and no check changes what waits.
const NO_CHECKS = { ...SHORT, secondsBetweenChecks: 600 };
// Long enough for another look, and for several.
const A_WHILE_MS = 1_500;
const SEVERAL_LOOKS_MS = 4_000;

test("an app that fails for its wait gets one failing message, and one when it works again", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAccount(app.url);
  await runWorker(SHORT);
  await owner.post("1");
  const pausedAt = await owner.failing();
  expect(await owner.failingMessage()).toMatchObject({
    sentAt: null,
    isEmailed: true,
  });
  await until(() => resend.sent.size === 1);
  await until(async () => (await owner.lastMessage()).outcome !== null);

  const failing = await owner.lastMessage();
  expect(failing).toMatchObject({
    kind: "failing",
    subject: `[Action needed] ${FAILING}`,
    outcome: "emailed",
    app: { id: owner.appId, name: "Orders app" },
  });
  expect(await owner.failingMessage()).toMatchObject({
    sentAt: failing.createdAt,
    isEmailed: true,
  });
  const waitedMs = Number(failing.createdAt) - pausedAt;
  expect(waitedMs).toBeGreaterThanOrEqual(WAIT_MS);
  expect(waitedMs).toBeLessThan(WAIT_MS + 3_000);

  await sleep(A_WHILE_MS);
  expect(await owner.told()).toEqual([FAILING]);
  app.switch = "working";
  await until(() => resend.sent.size === 2);
  await sleep(A_WHILE_MS);
  expect(await owner.told()).toEqual([FAILING, WORKING_AGAIN]);
  expect(await owner.failingMessage()).toBeNull();
  expect(resend.asks).toMatchObject([
    {
      key: `${owner.appId}:failing:${(await owner.outage()).startedAt.toISOString()}`,
      email: {
        from: "Catchup <notify@alerts.trycatchup.cloud>",
        to: ["riya@shop.in"],
      },
    },
    { email: { subject: `[Resolved] ${WORKING_AGAIN}` } },
  ]);
}, 30_000);

test("the first stuck event sends an email at once, and the next one goes out a day later with the count", async () => {
  const app = apps.add();
  app.answer = ({ body }) => ({
    status: body.toString() === "bad" ? 422 : 200,
    body: "No such order.",
  });
  const owner = await openAccount(app.url);
  // A day between two of these messages takes 12 seconds.
  await runWorker({
    ...SHORT,
    failuresInARowBeforePause: 100,
    secondsBetweenStuckMessages: 12,
  });
  await owner.post("bad");
  await until(async () => (await owner.page()).stuck === 1);
  const stuckAt = Date.now();
  await until(() => resend.sent.size === 1);
  expect(Date.now() - stuckAt).toBeLessThan(3_000);
  const first = await owner.lastMessage();
  expect(first).toMatchObject({
    kind: "stuck_events",
    subject: "[Action needed] 1 event to Orders app is stuck",
    body: `1 event to Orders app failed 5 times and we stopped trying. More events may get stuck after this one. We will not message you about them again for 24 hours. See the current list here.

Last reply from the app: 422 Unprocessable Entity, No such order.

The event is saved. Re-send it in Catchup when the app is ready.

Open Orders app in Catchup`,
  });

  for (const body of ["bad", "good", "bad"]) await owner.post(body);
  await until(async () => (await owner.page()).stuck === 3);
  expect(await owner.messages()).toHaveLength(1);
  await until(() => resend.sent.size === 2, 15_000);
  const second = await owner.lastMessage();
  expect(
    Number(second.createdAt) - Number(first.createdAt),
  ).toBeGreaterThanOrEqual(12_000);
  expect(second.subject).toBe(
    "[Action needed] 3 events to Orders app are stuck",
  );
  expect(second.body).toMatch(
    /^3 events to Orders app are stuck\. Each failed 5 times and we stopped trying\. /,
  );
  // No new one got stuck in the next day.
  await sleep(12_000 + SEVERAL_LOOKS_MS);
  expect(await owner.messages()).toHaveLength(2);
  expect(resend.asks).toHaveLength(2);
}, 60_000);

test("two workers that find the same message at the same time store it once and ask Resend once", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAccount(app.url);
  resend.answersAfterMs = 3_000;
  // The second worker looks while the first one is still saving, and again while Resend is still answering.
  await pool.query(`
    create function slow_message() returns trigger language plpgsql as $$ begin perform pg_sleep(2.5); return new; end $$;
    create trigger slow before insert on "Message" for each row execute function slow_message()`);
  const oneWaits = async () => {
    const { rowCount } = await pool.query(
      `select from pg_stat_activity where wait_event_type = 'Lock' and query like '%"Account"%'`,
    );
    return rowCount !== 0;
  };
  await runWorker(NO_CHECKS);
  const second = await startWorker(databaseUrl, NO_CHECKS, resend.url);
  try {
    await owner.post();
    // One waits for the other, so both found it.
    await until(oneWaits);
    await until(() => resend.asks.length > 0);
    await sleep(3_000 + SEVERAL_LOOKS_MS);
  } finally {
    await second.stop();
    await pool.query("drop function slow_message cascade");
  }
  expect(await owner.messages()).toHaveLength(1);
  expect(resend.asks).toHaveLength(1);
}, 40_000);

test("a worker that dies after Resend took the email and before that was saved asks again with the same key and words", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAccount(app.url);
  resend.answersAfterMs = 60_000;
  const first = await runWorker(NO_CHECKS);
  await owner.post("1");
  await until(() => resend.asks.length === 1);
  await first.kill();
  expect(await owner.lastMessage()).toMatchObject({ outcome: null });

  // One more is waiting by now, and Resend refuses the same key with other words.
  await owner.post("2");
  resend.answersAfterMs = 0;
  await runWorker({ ...NO_CHECKS, askResendAgainAfterSeconds: 2 });
  await until(async () => (await owner.lastMessage()).outcome === "emailed");
  await sleep(SEVERAL_LOOKS_MS);
  expect(resend.asks).toHaveLength(2);
  expect(resend.asks[1]).toMatchObject({
    key: resend.asks[0]?.key,
    email: resend.asks[0]?.email,
  });
  expect(resend.sent.size).toBe(1);
  expect(await owner.told()).toEqual([FAILING]);
}, 40_000);

test("the email of a worker that died is not asked for again while the first request can still be on its way", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openAccount(app.url);
  resend.answersAfterMs = 60_000;
  const first = await runWorker(NO_CHECKS);
  await owner.post("1");
  await until(() => resend.asks.length === 1);
  // One more is waiting by now, and Resend refuses the same key with other words.
  await owner.post("2");
  await owner.failing(2);
  await until(async () => {
    const { rowCount } = await pool.query(
      "select from pgboss.job where name = 'deliveries' and state = 'active'",
    );
    return rowCount === 0;
  });
  await first.kill();
  const left = await owner.lastMessage();
  expect(left).toMatchObject({ outcome: null });

  resend.answersAfterMs = 0;
  expect(await owner.lookAt(Number(left.createdAt) + 29 * SECOND)).toEqual([]);
  expect(resend.asks).toHaveLength(1);
  expect(await owner.lookAt(Number(left.createdAt) + 40 * SECOND)).toEqual([]);
  expect(await owner.lastMessage()).toMatchObject({ outcome: "emailed" });
  await owner.lookAt(Number(left.createdAt) + 90 * SECOND);
  expect(resend.asks).toHaveLength(2);
  expect(resend.asks[1]).toMatchObject({
    key: resend.asks[0]?.key,
    email: resend.asks[0]?.email,
  });
  expect(resend.sent.size).toBe(1);
  expect(await owner.told()).toEqual([FAILING]);
}, 30_000);

test.each([
  ["RESEND_API_KEY", "", "RESEND_API_KEY is not set"],
  ["RESEND_API_KEY", "re_a\nb", "RESEND_API_KEY has a space in it"],
  ["DASHBOARD_URL", "", "DASHBOARD_URL is not set"],
  ["DASHBOARD_URL", "catchup.test", "DASHBOARD_URL is not a full address"],
  ["DASHBOARD_URL", "localhost:3000", "DASHBOARD_URL is not a full address"],
])(
  "the worker does not start when %s is %j",
  (name, value, problem) => {
    const { status, stderr } = spawnSync(process.execPath, ["main.ts"], {
      cwd: join(import.meta.dirname, "..", "worker"),
      env: {
        ...process.env,
        DIRECT_URL: databaseUrl,
        RESEND_BASE_URL: NO_RESEND,
        RESEND_API_KEY: PLAYED_API_KEY,
        DASHBOARD_URL: "https://catchup.test",
        [name]: value,
      },
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(status).not.toBe(0);
    expect(stderr).toContain(problem);
  },
  15_000,
);

describe("looked for at the times that count", () => {
  beforeAll(async () => {
    // The worker sends and checks here, and its schedule finds nothing to do, so each look is one of the test's own.
    await pool.query(`
      create function skip() returns trigger language plpgsql as $$ begin return null; end $$;
      create trigger no_looks before insert on pgboss.job for each row when (new.name = 'messages') execute function skip()`);
  });

  /** One worker for every test of a group. Each test leaves it with nothing to do, because the tables are emptied then. */
  function shareWorker(changedRules: Partial<typeof rules>) {
    let shared: Awaited<ReturnType<typeof startWorker>> | undefined;
    beforeAll(async () => {
      shared = await startWorker(databaseUrl, changedRules);
    });
    afterAll(() => shared?.stop());
    afterEach(() =>
      until(async () => {
        const { rowCount } = await pool.query(
          "select from pgboss.job where state = 'active'",
        );
        return rowCount === 0;
      }),
    );
  }

  describe("when we check the app every second", () => {
    shareWorker({
      secondsBetweenTries: [0, 0, 0, 0],
      secondsBetweenChecks: 1,
      secondsBetweenLaterChecks: 1,
    });

    test("a long outage sends a reminder a day after the first message, one when we stop trying, and nothing more until Resume", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      await owner.post();
      const first = (await owner.failing()) + MINUTE;
      expect(await owner.lookAt(first)).toEqual([FAILING]);
      expect(await owner.lookAt(first + DAY - 1)).toEqual([]);
      expect(await owner.lookAt(first + DAY)).toEqual([STILL_FAILING]);
      expect(await owner.lookAt(first + 2 * DAY - 1)).toEqual([]);
      expect(await owner.lookAt(first + 2 * DAY)).toEqual([STILL_FAILING]);
      await stopChecking(owner);
      expect(await owner.lookAt(first + 3 * DAY)).toEqual([STOPPED]);
      expect(await owner.lookAt(first + 4 * DAY)).toEqual([]);
      expect(await owner.lookAt(first + 9 * DAY)).toEqual([]);

      // It is still broken, so its wait starts again.
      await owner.resume();
      await until(async () => (await owner.failingMessage()) !== null);
      const dueAt = Number((await owner.failingMessage())?.dueAt);
      expect(await owner.lookAt(dueAt - 1)).toEqual([]);
      expect(await owner.lookAt(dueAt)).toEqual([FAILING]);
      app.switch = "working";
      await owner.isOver();
      expect(await owner.lookAt(dueAt + MINUTE)).toEqual([WORKING_AGAIN]);
      expect(await owner.lookAt(dueAt + 9 * DAY)).toEqual([]);
    }, 30_000);

    test("an app that works when its owner resumes it after we stopped trying gets the working again message", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      await owner.post();
      const first = (await owner.failing()) + MINUTE;
      expect(await owner.lookAt(first)).toEqual([FAILING]);
      await stopChecking(owner);
      expect(await owner.lookAt(first + 3 * DAY)).toEqual([STOPPED]);
      app.switch = "working";
      await owner.resume();
      await owner.isOver();
      expect(await owner.lookAt(first + 4 * DAY)).toEqual([WORKING_AGAIN]);
    }, 30_000);

    test("a reminder promises nothing about the events of a sender that we have stopped trying", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      const postFromShopify = await owner.addPoster("shopify");
      await owner.post();
      await postFromShopify();
      const first = (await owner.failing(2, 2)) + MINUTE;
      expect(await owner.lookAt(first)).toEqual([
        "Orders app is failing. 2 events are waiting",
      ]);
      const route = (await owner.page()).routes.find(
        ({ sender }) => sender.name === "Shopify",
      );
      await pool.query(
        `update "Route" set "pausedAt" = "pausedAt" - interval '3 days' where id = $1`,
        [route?.id],
      );
      await until(async () =>
        (await owner.page()).routes.some(
          ({ checkingStoppedAt }) => checkingStoppedAt !== null,
        ),
      );
      expect(await owner.lookAt(first + DAY)).toEqual([STILL_FAILING]);
      expect((await owner.lastMessage()).body)
        .toContain(`We are still trying Stripe every 5 minutes. When the app answers, we will send everything that is waiting from Stripe. You do not need to re-send anything.

We have stopped trying Shopify. Its events are saved. Press Send all when the app is fixed.

We will email you when it is working again.`);
    }, 30_000);

    test("the played app writes down a check at its true time, also while a look stands at another time", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      await owner.post();
      await owner.failing();
      const before = app.requests.length;
      await at(Date.now() + DAY, () =>
        until(() => app.requests.length > before),
      );
      expect(app.requests[before]?.at).toBeLessThanOrEqual(Date.now());
    });

    test("a Resume that comes while we decide to say that we stopped trying is heard, and the wait starts again", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      await owner.post();
      await owner.failing();
      await beginEarlier(owner.appId, 3 * DAY);
      await stopChecking(owner);
      const holder = await pool.connect();
      try {
        // The look has read the app and now waits to read which events are waiting. Resume reads no events.
        await holder.query(`begin; lock table "Event"`);
        const looks = look();
        await until(async () => {
          const { rowCount } = await pool.query(
            `select from pg_locks
             where database = (select oid from pg_database where datname = current_database())
               and relation = '"Event"'::regclass and not granted`,
          );
          return rowCount !== 0;
        });
        await owner.resume();
        await holder.query("commit");
        await looks;
      } finally {
        holder.release();
      }
      await owner.failing();
      expect(await owner.lookAt(Date.now())).toEqual([]);
      expect(await owner.told()).toEqual([]);
      const dueAt = Number((await owner.failingMessage())?.dueAt);
      expect(await owner.lookAt(dueAt)).toEqual([FAILING]);
    }, 30_000);

    test("the message after 3 days says so in the decided words", async () => {
      const app = apps.add();
      app.answer = () => ({ status: 503, body: "<html>Busy</html>" });
      const owner = await openAccount(app.url);
      for (const body of ["1", "2"]) await owner.post(body);
      const pausedAt = await owner.failing(2);
      await stopChecking(owner);
      await owner.lookAt(pausedAt + 3 * DAY);
      expect(await owner.lastMessage()).toMatchObject({
        subject:
          "[Action needed] Orders app has failed for 3 days and we have stopped trying",
        body: `Orders app has failed for 3 days and we have stopped trying. 2 events are saved. Press Send all when the app is fixed.

That is 2 from Stripe.
Last reply from the app: 503 Service Unavailable, <html>Busy</html>.

New events are still saved. When you press Send all, we will send everything that is saved.

Open Orders app in Catchup`,
      });
    }, 30_000);
  });

  describe("when a route goes on after a failure", () => {
    test("two outages one after the other each send their own two messages", async () => {
      const app = apps.add();
      const failing = new Set(["from Stripe", "from Shopify"]);
      let shopifyTries = 0;
      app.answer = ({ body }) => {
        const sender = body.toString();
        if (sender === "from Shopify") shopifyTries += 1;
        return {
          status: failing.has(sender) ? 500 : 200,
          // Refused once, and then its next try is open while the other route has its outage.
          afterMs: sender === "from Shopify" && shopifyTries === 2 ? 5_000 : 0,
        };
      };
      const owner = await openAccount(app.url);
      const postFromShopify = await owner.addPoster("shopify");
      await runWorker({
        secondsBetweenTries: [0, 0, 0, 0],
        secondsBetweenChecks: 600,
      });
      await postFromShopify("from Shopify");
      await until(() => shopifyTries === 2);
      for (let sent = 0; sent < 3; sent += 1) await owner.post("from Stripe");
      const first = (await owner.failing(3)) + MINUTE;
      expect(await owner.lookAt(first)).toEqual([
        "Orders app is failing. 3 events are waiting",
      ]);
      failing.delete("from Stripe");
      await owner.tryNow();
      await owner.isOver();
      expect(shopifyTries).toBe(2);
      expect(await owner.lookAt(first + SECOND)).toEqual([
        "Orders app is working again. All 3 events delivered",
      ]);

      const second = (await owner.failing()) + MINUTE;
      expect(await owner.lookAt(second)).toEqual([FAILING]);
      failing.clear();
      await owner.tryNow();
      await owner.isOver();
      expect(await owner.lookAt(second + SECOND)).toEqual([WORKING_AGAIN]);
      expect(await owner.lookAt(second + DAY)).toEqual([]);
      expect(resend.sent.size).toBe(4);
    }, 30_000);

    test("an app that takes new events after a Resume is said to work again when all that waited got stuck", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      // Four failures pause it. After the Resume its five do not, because the app takes a new event between them.
      await runWorker({
        secondsBetweenTries: [0, 0, 0, 0],
        secondsBetweenChecks: 600,
        failuresInARowBeforePause: 4,
      });
      await owner.post("bad");
      const first = (await owner.failing()) + MINUTE;
      expect(await owner.lookAt(first)).toEqual([FAILING]);
      let tries = 0;
      let goOn = () => {};
      const isTaken = new Promise<void>((done) => (goOn = done));
      app.answer = ({ body }) => {
        if (body.toString() !== "bad") return { status: 200 };
        tries += 1;
        return { status: 500, ...(tries === 3 && { after: isTaken }) };
      };
      await owner.resume();
      await until(() => tries === 3);
      await owner.post("new");
      const isDelivered = { where: { state: "delivered" } } as const;
      await until(async () => (await prisma.delivery.count(isDelivered)) === 1);
      goOn();
      await owner.isOver();
      expect(await owner.lookAt(first + MINUTE)).toEqual([
        "Orders app is working again. 0 delivered, 1 is stuck",
      ]);
      const { finishedAt } =
        await prisma.delivery.findFirstOrThrow(isDelivered);
      expect((await owner.lastMessage()).body).toContain(
        `Orders app is working again since ${inIndia(Number(finishedAt), first + MINUTE)}. 0 delivered, 1 is stuck.`,
      );
    }, 30_000);

    /** The owner is told that the app is failing, and after her Resume the event that waited gets stuck. */
    async function getAllStuck() {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      // An event is stuck after one failed try, and two of those in a row pause the app.
      await runWorker({
        secondsBetweenTries: [],
        secondsBetweenChecks: 600,
        failuresInARowBeforePause: 2,
      });
      await owner.post("1");
      await until(async () => (await owner.page()).stuck === 1);
      await owner.post("2");
      const first = (await owner.failing()) + MINUTE;
      expect(await owner.lookAt(first)).toContain(FAILING);
      await owner.resume();
      await owner.isOver();
      expect(await owner.outage()).toMatchObject({ delivered: 0, stuck: 1 });
      expect(await owner.lookAt(first + MINUTE)).toEqual([]);
      return { app, owner, first };
    }

    test("no working again message comes when the owner re-sends the events that got stuck", async () => {
      const { app, owner, first } = await getAllStuck();
      app.switch = "working";
      await owner.resend("2");
      expect(await owner.lookAt(first + 2 * MINUTE)).toEqual([]);
      expect(await owner.lookAt(first + 9 * HOUR)).toEqual([]);

      // It goes on as the failure that she was told about.
      app.switch = "failing";
      await owner.post("3");
      await until(async () => (await owner.page()).stuck === 2);
      await owner.post("4");
      await owner.failing();
      expect(await owner.lookAt(first + 10 * HOUR)).toEqual([]);
      app.switch = "working";
      await owner.tryNow();
      await owner.isOver();
      expect(await owner.lookAt(first + 11 * HOUR)).toEqual([
        "Orders app is working again. All 2 events delivered",
      ]);
    }, 30_000);

    test("the working again message does not wait for an event that the owner re-sent, and says that it is waiting", async () => {
      const { app, owner, first } = await getAllStuck();
      let answer = () => {};
      const isAnswered = new Promise<void>((done) => (answer = done));
      app.answer = ({ body }) => ({
        status: 200,
        ...(body.toString() === "2" && { after: isAnswered }),
      });
      const isResent = owner.resend("2");
      await owner.post("3");
      const isDelivered = { where: { state: "delivered" } } as const;
      await until(async () => (await prisma.delivery.count(isDelivered)) === 1);
      expect(await owner.lookAt(first + 2 * MINUTE)).toEqual([
        "Orders app is working again. 0 delivered, 1 is waiting",
      ]);
      const { body } = await owner.lastMessage();
      expect(body).toContain(
        "0 delivered, 1 is waiting.\n\nYou re-sent the waiting event.\n\n",
      );
      answer();
      await isResent;
      expect(await owner.lookAt(first + 3 * MINUTE)).toEqual([]);
    }, 30_000);

    test("a reply to an event that was on its way when we paused does not say that the app works again", async () => {
      const app = apps.add();
      let answer = () => {};
      const isAnswered = new Promise<void>((done) => (answer = done));
      app.answer = ({ body }) =>
        body.toString() === "slow"
          ? { status: 200, after: isAnswered }
          : { status: 500 };
      const owner = await openAccount(app.url);
      await runWorker({
        secondsBetweenTries: [],
        secondsBetweenChecks: 600,
        failuresInARowBeforePause: 2,
      });
      await owner.post("slow");
      await until(() => app.requests.length === 1);
      await owner.post("1");
      await until(async () => (await owner.page()).stuck === 1);
      await owner.post("2");
      await until(
        async () => (await owner.page()).routes[0]?.state === "paused",
      );
      answer();
      await until(
        async () =>
          (await prisma.delivery.count({ where: { state: "delivered" } })) ===
          1,
      );
      const first = Number((await owner.outage()).pausedAt) + MINUTE;
      expect(await owner.lookAt(first)).toContain(FAILING);
      await owner.resume();
      await owner.isOver();
      expect(await owner.lookAt(first + MINUTE)).toEqual([]);
    }, 30_000);

    test("an app that fails again days after all that waited got stuck is told as failing again", async () => {
      const { app, owner, first } = await getAllStuck();
      await pool.query(`update "Outage" set "startedAt" = "startedAt" - interval '2 days',
        "pausedAt" = "pausedAt" - interval '2 days', "endedAt" = "endedAt" - interval '2 days'`);
      await owner.post("3");
      const again = (await owner.failing()) + MINUTE;
      expect(again).toBeGreaterThan(first);
      expect(await owner.lookAt(again)).toEqual([FAILING]);
      app.switch = "working";
      await owner.tryNow();
      await owner.isOver();
      expect((await owner.lookAt(again + MINUTE)).toSorted()).toEqual([
        "Orders app is working again. 0 delivered, 1 is stuck",
        WORKING_AGAIN,
      ]);
    }, 30_000);

    test("a sender whose events got through since the last outage starts one of its own", async () => {
      const { app, owner, first } = await getAllStuck();
      const postFromShopify = await owner.addPoster("shopify");
      app.switch = "working";
      await postFromShopify("taken");
      await until(
        async () =>
          (await prisma.delivery.count({ where: { state: "delivered" } })) ===
          1,
      );
      expect(await owner.lookAt(first + 2 * MINUTE)).toEqual([]);
      app.switch = "failing";
      await postFromShopify("3");
      await until(async () => (await owner.page()).stuck === 3);
      await postFromShopify("4");
      const again = (await owner.failing()) + 3 * MINUTE;
      expect(await owner.lookAt(again)).toEqual([FAILING]);
      expect((await owner.outagesOf(app.url)).last24Hours).toHaveLength(2);
    }, 30_000);

    test("an app that fails again before it took any event is told as failing once and as working again once", async () => {
      const { app, owner, first } = await getAllStuck();
      await owner.post("3");
      const again = (await owner.failing()) + 2 * MINUTE;
      expect(await owner.lookAt(again)).toEqual([]);
      expect(await owner.lookAt(first + DAY)).toContain(STILL_FAILING);
      app.switch = "working";
      await owner.tryNow();
      await owner.isOver();
      expect(await owner.lookAt(first + DAY + MINUTE)).toEqual([
        "Orders app is working again. 1 delivered, 1 is stuck",
      ]);
      const pairs = (await owner.told()).filter((subject) =>
        /is failing|working again/.test(subject),
      );
      expect(pairs).toHaveLength(2);
      expect((await owner.outagesOf(app.url)).last24Hours).toHaveLength(1);
    }, 30_000);

    test("Home counts the customers again when a failure that was over went on", async () => {
      const { app, owner } = await getAllStuck();
      const customers = async () => {
        const home = await findHome(prisma, owner.accountId, "Asia/Kolkata");
        return home.handled[0]?.facts.join();
      };
      expect(await customers()).not.toContain("customer");
      await owner.post(
        JSON.stringify({
          type: "payment_intent.succeeded",
          data: { object: { receipt_email: "asha@example.com" } },
        }),
      );
      await owner.failing();
      app.switch = "working";
      await owner.tryNow();
      await owner.isOver();
      expect((await owner.outagesOf(app.url)).last24Hours).toHaveLength(1);
      expect(await customers()).toContain("at least 1 customer");
    }, 30_000);

    test("the working again message of an outage in which nothing got through comes when the app takes its next event", async () => {
      const { app, owner, first } = await getAllStuck();
      app.switch = "working";
      await owner.post("3");
      await until(
        async () =>
          (await prisma.delivery.count({ where: { state: "delivered" } })) ===
          1,
      );
      expect(await owner.lookAt(first + HOUR)).toEqual([
        "Orders app is working again. 0 delivered, 1 is stuck",
      ]);
      expect(await owner.lookAt(first + 9 * HOUR)).toEqual([]);
    }, 30_000);

    test("the link of a stuck events message on the Messages page opens the stuck events of its app", async () => {
      const refusing = [apps.add(), apps.add()].map((app, index) => {
        const refused = `refused.by_${String(index)}`;
        app.answer = ({ body }) => ({
          status: body.includes(refused) ? 422 : 200,
        });
        return { app, refused };
      });
      const { accountId, post } = await sendTo(
        refusing.map(({ app }) => app.url),
      );
      await runWorker({ secondsBetweenTries: [] });
      for (const type of ["refused.by_0", "taken", "refused.by_1"])
        await post(JSON.stringify({ type }));
      await until(
        async () =>
          (await prisma.delivery.count({ where: { state: "stuck" } })) === 2,
      );
      await look();
      const { messages } = await findMessages(prisma, accountId);
      expect(messages).toHaveLength(2);
      for (const { app, refused } of refusing) {
        const { id } = await prisma.app.findFirstOrThrow({
          where: { url: app.url },
        });
        const message = messages.find((one) => one.app.id === id);
        const links = splitAtLinks(message?.body ?? "", id).filter(
          ({ href }) => href,
        );
        expect(links.map(({ text }) => text)).toEqual([
          "See the current list here",
        ]);
        const { searchParams } = new URL(
          links[0]?.href ?? "",
          "https://catchup.test",
        );
        const { events } = await findEvents(
          prisma,
          accountId,
          filtersOf(readEventsAddress(Object.fromEntries(searchParams))),
          50,
        );
        expect(events.map(({ type }) => type)).toEqual([refused]);
      }
    }, 30_000);

    test("the next message about stuck events comes a day after the last one, and only when new ones got stuck", async () => {
      const app = apps.add();
      app.answer = ({ body }) => ({
        status: body.toString() === "bad" ? 422 : 200,
      });
      const owner = await openAccount(app.url);
      await runWorker({
        secondsBetweenTries: [0, 0, 0, 0],
        failuresInARowBeforePause: 100,
      });
      await owner.post("bad");
      await until(async () => (await owner.page()).stuck === 1);
      const stuckAt = Date.now();
      expect(await owner.lookAt(stuckAt)).toEqual([
        "1 event to Orders app is stuck",
      ]);
      for (const body of ["bad", "good", "bad"]) await owner.post(body);
      await until(async () => (await owner.page()).stuck === 3);
      expect(await owner.lookAt(stuckAt + DAY - 1)).toEqual([]);
      expect(await owner.lookAt(stuckAt + DAY)).toEqual([
        "3 events to Orders app are stuck",
      ]);
      // No new one got stuck in the next day.
      expect(await owner.lookAt(stuckAt + 2 * DAY)).toEqual([]);
      expect(await owner.lookAt(stuckAt + 9 * DAY)).toEqual([]);
      expect(resend.sent.size).toBe(2);
    }, 30_000);

    test("the message after a wait of a minute says that we try every minute", async () => {
      const app = apps.add();
      app.answer = () => ({ status: 503, body: "Down for repairs." });
      const owner = await openAccount(app.url);
      // The checks come as often as they do for a real app.
      await runWorker({ secondsBetweenTries: [0, 0, 0, 0] });
      await owner.post();
      const first = (await owner.failing()) + MINUTE;
      expect(await owner.lookAt(first)).toEqual([FAILING]);
      const { startedAt } = await owner.outage();
      expect((await owner.lastMessage()).body).toBe(
        `Orders app has failed every delivery since ${inIndia(Number(startedAt), first)}, for 1 minute now.

1 event is waiting: 1 from Stripe.
Last reply from the app: 503 Service Unavailable, Down for repairs.

We are still trying every minute. When the app answers, we will send everything that is waiting. You do not need to re-send anything.

We will email you when it is working again.

Open Orders app in Catchup`,
      );
    }, 30_000);

    test("stuck events that the working again message tells about are that day's stuck events message", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      // Six failures in a row are the first two or three of each event, and then five more of the bad one do not pause it.
      await runWorker({
        secondsBetweenTries: [1, 0, 0, 0],
        secondsBetweenChecks: 600,
        failuresInARowBeforePause: 6,
      });
      for (const body of ["1", "bad", "3"]) await owner.post(body);
      const first = (await owner.failing(3)) + MINUTE;
      expect(await owner.lookAt(first)).toEqual([
        "Orders app is failing. 3 events are waiting",
      ]);
      app.answer = ({ body }) => ({
        status: body.toString() === "bad" ? 500 : 200,
      });
      await owner.tryNow();
      await owner.isOver();
      expect(await owner.lookAt(first + MINUTE)).toEqual([
        "Orders app is working again. 2 delivered, 1 is stuck",
      ]);
      const { body } = await owner.lastMessage();
      expect(await owner.lookAt(first + 20 * HOUR)).toEqual([]);
      expect(await owner.lookAt(first + 9 * DAY)).toEqual([]);
      const { events } = await owner.outage();
      const since = Math.min(
        ...events.flatMap(({ delivery }) =>
          delivery.state === "delivered" ? Number(delivery.finishedAt) : [],
        ),
      );
      expect(body).toBe(
        `Orders app is working again since ${inIndia(since, first + MINUTE)}. 2 delivered, 1 is stuck.

The stuck event failed 5 times and we stopped trying. Re-send it in Catchup when the app is ready.

Open Orders app in Catchup`,
      );
    }, 30_000);

    test("a stuck event that its owner has re-sent already is not called stuck when the app works again", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      await runWorker({
        secondsBetweenTries: [1, 0, 0, 0],
        secondsBetweenChecks: 600,
        failuresInARowBeforePause: 6,
      });
      for (const body of ["1", "bad", "3"]) await owner.post(body);
      const first = (await owner.failing(3)) + MINUTE;
      expect(await owner.lookAt(first)).toEqual([
        "Orders app is failing. 3 events are waiting",
      ]);
      app.answer = ({ body }) => ({
        status: body.toString() === "bad" ? 500 : 200,
      });
      await owner.tryNow();
      await owner.isOver();
      expect((await owner.outage()).stuck).toBe(1);
      app.answer = () => ({ status: 200 });
      await owner.resend("bad");
      expect(await owner.lookAt(first + MINUTE)).toEqual([
        "Orders app is working again. All 3 events delivered",
      ]);
      // That message told of no stuck event, so the next one is not kept back for a day.
      app.answer = () => ({ status: 422 });
      await owner.post("bad too");
      await until(async () => (await owner.page()).stuck === 1);
      expect(await owner.lookAt(first + 2 * MINUTE)).toEqual([
        "1 event to Orders app is stuck",
      ]);
    }, 30_000);
  });

  describe("when nothing changes until the owner presses a button", () => {
    shareWorker({
      failuresInARowBeforePause: 1,
      secondsBetweenChecks: 600,
      openTriesPerApp: 14,
    });

    test("an account reads none of another account's messages", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      const other = await openAccount(apps.add().url);
      await owner.post();
      const first = (await owner.failing()) + MINUTE;
      expect(await owner.lookAt(first)).toEqual([FAILING]);
      expect(await owner.failingMessage()).not.toBeNull();
      expect(await findMessages(prisma, other.accountId)).toMatchObject({
        messages: [],
        total: 0,
      });
      expect(
        await findFailingMessage(prisma, other.accountId, owner.appId),
      ).toBeNull();
    });

    test("a last reply of more than 100 characters is cut there", async () => {
      const upTo100 = `${"a".repeat(99)}🙂`;
      for (const [reply, shown] of [
        [upTo100, `${upTo100}.`],
        [`${upTo100}b`, `${upTo100}….`],
      ] as const) {
        const app = apps.add();
        app.answer = () => ({ status: 500, body: reply });
        const owner = await openAccount(app.url);
        await owner.post();
        expect(await owner.lookAt((await owner.failing()) + MINUTE)).toEqual([
          FAILING,
        ]);
        expect((await owner.lastMessage()).body.split("\n")).toContain(
          `Last reply from the app: 500 Internal Server Error, ${shown}`,
        );
      }
    });

    test("a long error of the connection is cut short like a reply", async () => {
      const app = apps.add();
      const owner = await openAccount(app.url.replace("http:", "https:"));
      await owner.post();
      await owner.lookAt((await owner.failing()) + MINUTE);
      const line = (await owner.lastMessage()).body
        .split("\n")
        .find((text) => text.startsWith("Last reply"));
      expect(line).toMatch(
        /^Last reply from the app: the request failed: .{80}…\.$/,
      );
    });

    test("an outage that is over before the wait is up sends nothing, however often it happens", async () => {
      const app = apps.add();
      const owner = await openAccount(app.url, 5);
      for (const body of ["1", "2"]) {
        app.switch = "failing";
        await owner.post(body);
        const pausedAt = await owner.failing();
        expect(await owner.lookAt(pausedAt + 5 * MINUTE - 1)).toEqual([]);
        app.switch = "working";
        await owner.tryNow();
        await owner.isOver();
      }
      expect((await owner.outagesOf(app.url)).last24Hours).toHaveLength(2);
      expect(await owner.lookAt(Date.now() + 5 * MINUTE)).toEqual([]);
      expect(await owner.lookAt(Date.now() + DAY)).toEqual([]);
      expect(resend.asks).toEqual([]);
    });

    test("an app that fails again before everything is delivered sends nothing new", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      for (const body of ["1", "2", "3", "4"]) await owner.post(body);
      const first = (await owner.failing(4)) + MINUTE;
      expect(await owner.lookAt(first)).toEqual([
        "Orders app is failing. 4 events are waiting",
      ]);
      app.answer = ({ body }) => ({
        status: body.toString() === "1" ? 200 : 500,
      });
      await owner.tryNow();
      await until(
        async () => ((await owner.page()).routes[0]?.pauseNumber ?? 0) >= 2,
      );
      expect((await owner.outage()).delivered).toBe(1);
      for (const later of [SECOND, 5 * MINUTE, 20 * HOUR])
        expect(await owner.lookAt(first + later)).toEqual([]);
      app.answer = () => ({ status: 200 });
      await owner.tryNow();
      await owner.isOver();
      expect(await owner.lookAt(first + 21 * HOUR)).toEqual([
        "Orders app is working again. All 4 events delivered",
      ]);
    });

    test("two senders failing for one app are one message that names both, and two apps are two messages", async () => {
      const both = [apps.add(), apps.add()];
      for (const app of both) app.switch = "failing";
      const owner = await sendTo(both.map(({ url }) => url));
      const postFromShopify = await owner.addPoster("shopify");
      for (const { id } of await prisma.app.findMany())
        await updateApp(prisma, owner.accountId, id, {
          minutesBeforeFailingMessage: 1,
        });
      await owner.post("1");
      for (const body of ["2", "3"]) await postFromShopify(body);
      for (const { url } of both)
        await until(async () => {
          const { open } = await owner.outagesOf(url);
          return open?.waiting === 3;
        });
      await at(Date.now() + MINUTE, look);
      await at(Date.now() + 2 * MINUTE, look);

      const messages = await owner.messages();
      expect(messages).toHaveLength(2);
      expect(new Set(messages.map((message) => message.app.id)).size).toBe(2);
      expect(messages.map(({ subject }) => subject).toSorted()).toEqual([
        "[Action needed] Orders app 2 is failing. 3 events are waiting",
        "[Action needed] Orders app is failing. 3 events are waiting",
      ]);
      for (const { body } of messages)
        expect(body).toContain(
          "3 events are waiting: 2 from Shopify, 1 from Stripe.",
        );
    });

    test("a message names only the sender whose events fail while another one gets through", async () => {
      const app = apps.add();
      app.answer = ({ body }) => ({
        status: body.toString() === "from Shopify" ? 200 : 500,
      });
      const owner = await openAccount(app.url);
      const postFromShopify = await owner.addPoster("shopify");
      await owner.post("from Stripe");
      await postFromShopify("from Shopify");
      const first = (await owner.failing()) + MINUTE;
      expect(await owner.lookAt(first)).toEqual([FAILING]);
      const { body } = await owner.lastMessage();
      const { startedAt } = await owner.outage();
      expect(body).toContain(
        `Orders app has failed every delivery from Stripe since ${inIndia(Number(startedAt), first)}, for `,
      );
      expect(body).toContain("1 event is waiting: 1 from Stripe.");
    });

    test("a message does not say of a sender that failed later that it failed since the app did", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      const postFromShopify = await owner.addPoster("shopify");
      for (const body of ["1", "2"]) await owner.post(body);
      await owner.failing(2);
      // Stripe gets through again, and its second event keeps the outage open.
      let release = () => {};
      const isTold = new Promise<void>((done) => (release = done));
      app.answer = ({ body }) => {
        if (body.toString() === "1") return { status: 200 };
        return body.toString() === "2"
          ? { status: 200, after: isTold }
          : { status: 500 };
      };
      await owner.tryNow();
      await until(async () => (await owner.outage()).delivered === 1);
      await postFromShopify("3");
      await until(async () =>
        (await owner.page()).routes.some(
          ({ sender, state }) =>
            sender.name === "Shopify" && state === "paused",
        ),
      );
      const dueAt = Number((await owner.failingMessage())?.dueAt);
      await owner.lookAt(dueAt);
      const { body } = await owner.lastMessage();
      release();
      const { startedAt } = await owner.outage();
      expect(body).toContain(
        `Orders app has been failing since ${inIndia(Number(startedAt), dueAt)}, for `,
      );
      expect(body).toContain(
        " now. Right now it fails deliveries from Shopify.",
      );
      app.answer = undefined;
      app.switch = "working";
      await owner.tryNow();
      await owner.isOver();
    });

    test("a message does not say that every delivery failed when the app took one after the failing began", async () => {
      const app = apps.add();
      app.answer = ({ body }) => ({
        status: body.toString() === "taken" ? 200 : 500,
      });
      const owner = await openAccount(app.url);
      const postFromShopify = await owner.addPoster("shopify");
      await owner.post();
      await owner.failing();
      await postFromShopify("taken");
      await until(
        async () =>
          (await owner.events()).at(-1)?.deliveries[0]?.state === "delivered",
      );
      await postFromShopify("refused");
      const first = (await owner.failing(2, 2)) + MINUTE;
      expect(await owner.lookAt(first)).toEqual([
        "Orders app is failing. 2 events are waiting",
      ]);
      const { startedAt } = await owner.outage();
      const sentence = `Orders app has failed deliveries since ${inIndia(Number(startedAt), first)}, for 1 minute now.`;
      expect((await owner.lastMessage()).body).toContain(sentence);
      expect(resend.asks).toHaveLength(1);
      expect(resend.asks[0]?.email.subject).toBe(
        "[Action needed] Orders app is failing. 2 events are waiting",
      );
      expect(resend.asks[0]?.email.text).toContain(sentence);
      expect(resend.asks[0]?.email.html).toContain(sentence);
    });

    test("changing the wait while the app is failing counts from when the failing began", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url, 30);
      await owner.post();
      const pausedAt = await owner.failing();
      expect(Number((await owner.failingMessage())?.dueAt)).toBe(
        pausedAt + 30 * MINUTE,
      );
      expect(await owner.lookAt(pausedAt + 10 * MINUTE)).toEqual([]);
      await owner.change({ minutesBeforeFailingMessage: 5 });
      expect(Number((await owner.failingMessage())?.dueAt)).toBe(
        pausedAt + 5 * MINUTE,
      );
      // At the next look, and not after another wait.
      expect(await owner.lookAt(pausedAt + 10 * MINUTE)).toEqual([FAILING]);
    });

    test("turning off the only sender that fails ends the outage and does not say that the app works again", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      await owner.post();
      const first = (await owner.failing()) + MINUTE;
      expect(await owner.lookAt(first)).toEqual([FAILING]);
      await owner.untick("Stripe");
      await owner.isOver();
      expect(await owner.lookAt(first + MINUTE)).toEqual([]);
      expect(await owner.lookAt(first + 2 * DAY)).toEqual([]);

      // Nothing can come for that outage any more, so no look reads it again.
      const holder = await pool.connect();
      let looks = Promise.resolve();
      try {
        await holder.query(`begin; lock table "EarlierRun"`);
        looks = look();
        const isDone = looks.then(() => true);
        expect(await Promise.race([isDone, sleep(3_000, false)])).toBe(true);
      } finally {
        await holder.query("rollback");
        holder.release();
        await looks;
      }
    });

    test("the time that the owner had the app paused does not count, and its wait starts again after Resume", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      await owner.post();
      await owner.failing();
      await beginEarlier(owner.appId, 20 * HOUR);
      await owner.pause();
      await owner.resume();
      await owner.failing();
      expect(await owner.lookAt(Date.now())).toEqual([]);
      const dueAt = Number((await owner.failingMessage())?.dueAt);
      expect(await owner.lookAt(dueAt - 1)).toEqual([]);
      expect(await owner.lookAt(dueAt)).toEqual([FAILING]);
      // It is still the same failure, so every message and every page tells it from its start.
      const { startedAt } = await owner.outage();
      const since = Number(startedAt);
      expect(Date.now() - since).toBeGreaterThan(20 * HOUR);
      expect((await owner.lastMessage()).body).toContain(
        `Orders app has failed every delivery since ${inIndia(since, dueAt)}, for 20 hours`,
      );
      expect((await owner.page()).since).toEqual(startedAt);
      const { apps: rows } = await findHomeTable(prisma, owner.accountId);
      expect(rows[0]?.since).toEqual(startedAt);
      const home = await findHome(prisma, owner.accountId, "Asia/Kolkata");
      const clock = inIndia(since, since);
      expect(home.happeningNow[0]?.facts[0]).toMatch(
        new RegExp(`^Failing since (yesterday )?${clock}\\. `),
      );
      expect(await owner.lookAt(dueAt + DAY)).toEqual([STILL_FAILING]);
      expect((await owner.lastMessage()).body).toContain(
        `Orders app is still failing, since ${inIndia(since, dueAt + DAY)}.`,
      );
    });

    test("an app that still fails after a pause that its owner made while it was failing gets a new failing message", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      await owner.post();
      const first = (await owner.failing()) + MINUTE;
      expect(await owner.lookAt(first)).toEqual([FAILING]);
      await owner.pause();
      await owner.resume();
      await owner.failing();
      const dueAt = Number((await owner.failingMessage())?.dueAt);
      expect(await owner.lookAt(dueAt - 1)).toEqual([]);
      expect(await owner.lookAt(dueAt)).toEqual([FAILING]);
      app.switch = "working";
      await owner.tryNow();
      await owner.isOver();
      expect(await owner.lookAt(dueAt + MINUTE)).toEqual([WORKING_AGAIN]);
      expect(await owner.lookAt(dueAt + 9 * DAY)).toEqual([]);
    });

    test("an app that takes events again and fails again before the wait is up starts its wait again", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      for (const body of ["1", "2"]) await owner.post(body);
      await owner.failing(2);
      await beginEarlier(owner.appId, 40 * SECOND);
      app.answer = ({ body }) => ({
        status: body.toString() === "1" ? 200 : 500,
      });
      await owner.tryNow();
      await until(
        async () => ((await owner.page()).routes[0]?.pauseNumber ?? 0) >= 2,
      );
      expect((await owner.outage()).delivered).toBe(1);
      const now = Date.now();
      const dueAt = Number((await owner.failingMessage())?.dueAt);
      expect(dueAt).toBeGreaterThan(now + 50 * SECOND);
      expect(await owner.lookAt(dueAt - 1)).toEqual([]);
      expect(await owner.lookAt(dueAt)).toEqual([FAILING]);
      expect((await owner.page()).since).toEqual(
        (await owner.outage()).startedAt,
      );
      // It took one of them in between.
      expect((await owner.lastMessage()).body).toContain(
        `has failed deliveries since ${inIndia(Number((await owner.outage()).startedAt), dueAt)}, for 1 minute now.`,
      );
    });

    test("an event that the app took still starts the wait again when its owner re-sent it before the app failed again", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      for (const body of ["1", "2"]) await owner.post(body);
      await owner.failing(2);
      await beginEarlier(owner.appId, 40 * SECOND);
      let failAgain = () => {};
      const isResent = new Promise<void>((done) => (failAgain = done));
      app.answer = ({ body }) =>
        body.toString() === "1"
          ? { status: 200 }
          : { status: 500, after: isResent };
      await owner.tryNow();
      await until(async () => (await owner.outage()).delivered === 1);
      await owner.resend("1");
      failAgain();
      await until(
        async () => ((await owner.page()).routes[0]?.pauseNumber ?? 0) >= 2,
      );
      const now = Date.now();
      const dueAt = Number((await owner.failingMessage())?.dueAt);
      expect(dueAt).toBeGreaterThan(now + 50 * SECOND);
      expect(await owner.lookAt(dueAt - 1)).toEqual([]);
      expect(await owner.lookAt(dueAt)).toEqual([FAILING]);
    });

    test("a Resume of an app that still fails and took nothing in between does not start its wait again", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      await owner.post();
      await owner.failing();
      await beginEarlier(owner.appId, MINUTE);
      await owner.resume();
      await owner.failing();
      expect(await owner.lookAt(Date.now())).toEqual([FAILING]);
      expect((await owner.page()).since).toEqual(
        (await owner.outage()).startedAt,
      );
    });

    test("a new event that the app took after a Resume starts the wait again when the app fails again", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      await owner.post("1");
      await owner.failing();
      await beginEarlier(owner.appId, 40 * SECOND);
      let failAgain = () => {};
      const isTaken = new Promise<void>((done) => (failAgain = done));
      app.answer = ({ body }) =>
        body.toString() === "1"
          ? { status: 500, after: isTaken }
          : { status: 200 };
      await owner.resume();
      await owner.post("new");
      await until(
        async () =>
          (await prisma.delivery.count({ where: { state: "delivered" } })) ===
          1,
      );
      failAgain();
      await owner.failing();
      const dueAt = Number((await owner.failingMessage())?.dueAt);
      expect(dueAt).toBeGreaterThan(Date.now() + 50 * SECOND);
      expect(await owner.lookAt(dueAt - 1)).toEqual([]);
      expect(await owner.lookAt(dueAt)).toEqual([FAILING]);
    });

    test("new events of a sender that recovered do not start the wait again for the one that still fails", async () => {
      const app = apps.add();
      let refused = "from S";
      app.answer = ({ body }) => ({
        status: body.toString().startsWith(refused) ? 500 : 200,
      });
      const owner = await openAccount(app.url, 30);
      const postFromShopify = await owner.addPoster("shopify");
      await owner.post("from Stripe");
      await postFromShopify("from Shopify");
      await owner.failing(2, 2);
      refused = "from Shopify";
      await owner.tryNow();
      await owner.failing(1);
      const resumed = async () => {
        const pauses = async () =>
          (await owner.page()).routes.reduce(
            (sum, { pauseNumber }) => sum + pauseNumber,
            0,
          );
        const before = await pauses();
        await owner.resume();
        await until(async () => (await pauses()) > before);
        return (await owner.failingMessage())?.dueAt;
      };
      const dueAt = await resumed();
      await owner.post("from Stripe again");
      await until(
        async () =>
          (await prisma.delivery.count({ where: { state: "delivered" } })) ===
          2,
      );
      expect(await resumed()).toEqual(dueAt);
    });

    test("what a sender got through before it joined the outage does not start the wait again", async () => {
      const app = apps.add();
      app.answer = ({ body }) => ({
        status: body.toString() === "taken" ? 200 : 500,
      });
      const owner = await openAccount(app.url, 30);
      const postFromShopify = await owner.addPoster("shopify");
      await owner.post("from Stripe");
      await owner.failing();
      const dueAt = (await owner.failingMessage())?.dueAt;
      await postFromShopify("taken");
      await until(
        async () =>
          (await prisma.delivery.count({ where: { state: "delivered" } })) ===
          1,
      );
      await postFromShopify("from Shopify");
      await owner.failing(2, 2);

      // Shopify is the first to be paused again.
      let answer = () => {};
      const isAnswered = new Promise<void>((done) => (answer = done));
      app.answer = ({ body }) => ({
        status: 500,
        ...(body.toString() === "from Stripe" && { after: isAnswered }),
      });
      const isPausedAgain = (sender: string) =>
        until(async () => {
          const { routes } = await owner.page();
          const route = routes.find((one) => one.sender.name === sender);
          return route?.pauseNumber === 2;
        });
      await owner.resume();
      await isPausedAgain("Shopify");
      answer();
      await isPausedAgain("Stripe");
      expect((await owner.failingMessage())?.dueAt).toEqual(dueAt);
    });

    test("a reply to an event that was on its way when we paused does not start the wait again", async () => {
      const app = apps.add();
      let answer = () => {};
      const isAnswered = new Promise<void>((done) => (answer = done));
      app.answer = ({ body }) =>
        body.toString() === "slow"
          ? { status: 200, after: isAnswered }
          : { status: 500 };
      const owner = await openAccount(app.url, 30);
      await owner.post("slow");
      await until(() => app.requests.length === 1);
      await owner.post("1");
      await until(
        async () => (await owner.page()).routes[0]?.state === "paused",
      );
      const dueAt = (await owner.failingMessage())?.dueAt;
      answer();
      await until(
        async () =>
          (await prisma.delivery.count({ where: { state: "delivered" } })) ===
          1,
      );
      await owner.resume();
      await until(
        async () => ((await owner.page()).routes[0]?.pauseNumber ?? 0) >= 2,
      );
      expect((await owner.failingMessage())?.dueAt).toEqual(dueAt);
    });

    test("events that the app took from another sender do not start the wait again", async () => {
      const app = apps.add();
      app.answer = ({ body }) => ({
        status: body.toString() === "taken" ? 200 : 500,
      });
      const owner = await openAccount(app.url);
      const postFromShopify = await owner.addPoster("shopify");
      await owner.post();
      await owner.failing();
      await beginEarlier(owner.appId, MINUTE);
      await postFromShopify("taken");
      await until(
        async () =>
          (await prisma.delivery.count({ where: { state: "delivered" } })) ===
          1,
      );
      await owner.resume();
      await until(
        async () => ((await owner.page()).routes[0]?.pauseNumber ?? 0) >= 2,
      );
      expect(await owner.lookAt(Date.now())).toEqual([FAILING]);
    });

    test("a second sender that starts to fail later does not start the wait again", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url, 5);
      const postFromShopify = await owner.addPoster("shopify");
      await owner.post();
      await owner.failing();
      await beginEarlier(owner.appId, 5 * MINUTE);
      await postFromShopify();
      await owner.failing(2, 2);
      expect(await owner.lookAt(Date.now())).toEqual([
        "Orders app is failing. 2 events are waiting",
      ]);
    });

    test("an app that was failing for two senders is working again when one recovers and the owner turns the other one off", async () => {
      const app = apps.add();
      const failing = new Set(["from Stripe", "from Shopify"]);
      app.answer = ({ body }) => ({
        status: failing.has(body.toString()) ? 500 : 200,
      });
      const owner = await openAccount(app.url);
      const postFromShopify = await owner.addPoster("shopify");
      await owner.post("from Stripe");
      await postFromShopify("from Shopify");
      const first = (await owner.failing(2, 2)) + MINUTE;
      expect(await owner.lookAt(first)).toEqual([
        "Orders app is failing. 2 events are waiting",
      ]);
      failing.delete("from Stripe");
      await owner.tryNow();
      await owner.failing(1);
      // Shopify fails once more, after Stripe has recovered.
      const allAnswered = async () =>
        (await prisma.try.count({ where: { outcome: null } })) === 0;
      await until(allAnswered);
      const tries = app.requests.length;
      await owner.tryNow();
      await until(() => app.requests.length > tries);
      await until(allAnswered);
      const endedAt = first + 5 * MINUTE;
      await at(endedAt, () => owner.untick("Shopify"));
      await owner.isOver();
      expect(await owner.lookAt(first + 10 * MINUTE)).toEqual([
        "Orders app is working again. 1 delivered, 1 was not sent",
      ]);
      expect((await owner.lastMessage()).body).toContain(
        `Orders app is working again since ${inIndia(endedAt, first + 10 * MINUTE)}. 1 delivered, 1 was not sent.`,
      );
    });

    test("an app is still said to work again when the event that showed it was re-sent", async () => {
      const app = apps.add();
      const failing = new Set(["from Stripe", "from Shopify"]);
      app.answer = ({ body }) => ({
        status: failing.has(body.toString()) ? 500 : 200,
      });
      const owner = await openAccount(app.url);
      const postFromShopify = await owner.addPoster("shopify");
      await owner.post("from Stripe");
      await postFromShopify("from Shopify");
      const first = (await owner.failing(2, 2)) + MINUTE;
      expect(await owner.lookAt(first)).toEqual([
        "Orders app is failing. 2 events are waiting",
      ]);
      failing.delete("from Stripe");
      await owner.tryNow();
      await owner.failing(1);
      await owner.resend("from Stripe");
      await owner.untick("Shopify");
      await owner.isOver();
      expect(await owner.lookAt(first + MINUTE)).toEqual([
        "Orders app is working again. 1 delivered, 1 was not sent",
      ]);
    });

    test("an app that its owner paused gets a reminder after an hour and then once a day, until Resume", async () => {
      const app = apps.add();
      const owner = await openAccount(app.url);
      const postFromShopify = await owner.addPoster("shopify");
      await owner.pause();
      const shortPause = Number((await owner.page()).since);
      await owner.post("1");
      expect(await owner.lookAt(shortPause + HOUR - 1)).toEqual([]);
      await owner.resume();
      await owner.finished();
      expect(await owner.lookAt(shortPause + HOUR)).toEqual([]);

      await owner.pause();
      const pausedAt = Number((await owner.page()).since);
      for (const body of ["2", "3"]) await owner.post(body);
      await postFromShopify("4");
      const first = pausedAt + HOUR;
      expect(await owner.lookAt(first - 1)).toEqual([]);
      expect(await owner.lookAt(first)).toEqual([PAUSED]);
      const when = inIndia(pausedAt, first);
      expect(await owner.lastMessage()).toMatchObject({
        kind: "paused_by_owner",
        subject: "[Action needed] You paused Orders app and it is still paused",
        body: `You paused Orders app ${when.includes(" ") ? `on ${when.replace(" ", " at ")}` : `at ${when}`} and it is still paused. 3 events are waiting. Press Resume to send them.

That is 2 from Stripe, 1 from Shopify.
New events are saved, and we send nothing to Orders app until you press Resume.

Open Orders app in Catchup`,
      });
      expect(await owner.lookAt(first + DAY - 1)).toEqual([]);
      expect(await owner.lookAt(first + DAY)).toEqual([PAUSED]);
      expect((await owner.lastMessage()).body).toContain(
        `on ${inIndia(pausedAt, first + DAY).replace(" ", " at ")} and it is still paused`,
      );

      await owner.resume();
      await owner.finished();
      expect(await owner.lookAt(first + 2 * DAY)).toEqual([]);
    });

    test("when the owner pauses an app she was told is failing, the reminders of the pause take over", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      await owner.post();
      const first = (await owner.failing()) + MINUTE;
      expect(await owner.lookAt(first)).toEqual([FAILING]);
      await owner.pause();
      expect(await owner.failingMessage()).toBeNull();
      const pausedAt = Number((await owner.page()).since);
      expect(await owner.lookAt(pausedAt + HOUR)).toEqual([PAUSED]);
      expect(await owner.lookAt(first + DAY)).toEqual([]);
      expect(await owner.lookAt(pausedAt + HOUR + DAY)).toEqual([PAUSED]);
      app.switch = "working";
      await owner.resume();
      await owner.isOver();
      expect(await owner.lookAt(pausedAt + 2 * DAY)).toEqual([WORKING_AGAIN]);
    });

    test("the 20th email in 24 hours says it is the last one, and the 21st message is not emailed until the count starts again", async () => {
      const all = Array.from({ length: 21 }, () => apps.add());
      for (const app of all) app.switch = "failing";
      const { accountId, post } = await sendTo(all.map(({ url }) => url));
      const saved = await prisma.app.findMany({ orderBy: { id: "asc" } });
      // 19 messages after a minute, the 20th after 5 and the 21st after 15.
      for (const [index, { id }] of saved.entries())
        await updateApp(prisma, accountId, id, {
          minutesBeforeFailingMessage: index < 19 ? 1 : index === 19 ? 5 : 15,
        });
      await post();
      await until(
        async () =>
          (await prisma.route.count({ where: { state: "paused" } })) === 21,
      );
      const pausedAt = Date.now();
      const read = () => findMessages(prisma, accountId);
      const LAST =
        "This is the last email today. Further messages are in the product.";

      await at(pausedAt + MINUTE, look);
      const start = await read();
      expect(start.messages).toHaveLength(19);
      expect(start.messages.some(({ body }) => body.includes(LAST))).toBe(
        false,
      );
      await at(pausedAt + 5 * MINUTE, look);
      const [twentieth] = (await read()).messages;
      const last = saved.at(-1)?.id ?? "";
      expect(await findFailingMessage(prisma, accountId, last)).toMatchObject({
        sentAt: null,
        isEmailed: false,
      });
      expect(twentieth?.outcome).toBe("emailed");
      expect(twentieth?.body).toContain(LAST);
      await at(pausedAt + 15 * MINUTE, look);
      const { messages, total, emailsStartAgainAt } = await at(
        pausedAt + 15 * MINUTE,
        read,
      );
      expect(total).toBe(21);
      expect(messages[0]).toMatchObject({ outcome: "limit_reached" });
      expect(messages[0]?.body).not.toContain(LAST);
      expect(resend.asks).toHaveLength(20);
      expect(Number(emailsStartAgainAt)).toBe(pausedAt + MINUTE + DAY);

      const resume = async (ids: string[]) => {
        for (const id of ids) await resumeApp(prisma, queue, accountId, id);
        await until(
          async () =>
            (await prisma.outage.count({
              where: { appId: { in: ids }, endedAt: null },
            })) === 0,
        );
      };
      const [firstApp = "", ...rest] = saved.map(({ id }) => id);
      for (const app of all) app.switch = "working";
      await resume([firstApp]);
      await at(pausedAt + MINUTE + DAY - 1, look);
      expect((await read()).messages[0]).toMatchObject({
        kind: "working_again",
        outcome: "limit_reached",
      });
      await resume(rest);
      await at(pausedAt + MINUTE + DAY, look);
      expect(await read()).toMatchObject({ total: 42 });
      expect(resend.sent.size).toBe(40);
    }, 30_000);

    test("an account with no real inbox gets every message in the product, and Resend is asked nothing", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url, 1, false);
      await owner.post();
      const first = (await owner.failing()) + MINUTE;
      const said = { isEmailed: false };
      expect(await owner.failingMessage()).toMatchObject(said);
      expect(await owner.lookAt(first)).toEqual([FAILING]);
      expect(await owner.failingMessage()).toMatchObject(said);
      expect(await owner.lastMessage()).toMatchObject({
        outcome: "no_real_inbox",
        body: expect.stringContaining(
          "We will post a message here when it is working again.",
        ) as string,
      });
      app.switch = "working";
      await owner.tryNow();
      await owner.isOver();
      expect(await owner.lookAt(first + MINUTE)).toEqual([WORKING_AGAIN]);
      expect(await owner.lastMessage()).toMatchObject({
        outcome: "no_real_inbox",
      });
      await owner.lookAt(first + HOUR);
      expect(resend.asks).toEqual([]);
    });

    test("two looks that find the same message at the same time store it once and ask Resend once", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      await owner.post();
      const first = (await owner.failing()) + MINUTE;
      // The second look finds the message while the first one still saves it, and again while the first one takes it to send.
      await pool.query(`
        create function slow_message() returns trigger language plpgsql as $$ begin perform pg_sleep(0.7); return new; end $$;
        create trigger slow before insert or update on "Message" for each row execute function slow_message()`);
      const waitsFor = async (table: string) => {
        const { rowCount } = await pool.query(
          "select from pg_stat_activity where wait_event_type = 'Lock' and query like $1",
          [`%"${table}"%`],
        );
        return rowCount !== 0;
      };
      try {
        await at(first, async () => {
          const looks = Promise.all([look(), look()]);
          await until(() => waitsFor("Account"));
          await until(() => waitsFor("Message"));
          await looks;
        });
      } finally {
        await pool.query("drop function slow_message cascade");
      }
      expect(await owner.told()).toEqual([FAILING]);
      expect(resend.asks).toHaveLength(1);
    });

    test("an email that Resend refuses is kept as not emailed with the reason, and the next one is asked for", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      const message = "You have exceeded your daily email sending quota.";
      resend.answer = () => ({
        status: 429,
        body: { statusCode: 429, name: "daily_quota_exceeded", message },
      });
      await owner.post();
      const first = (await owner.failing()) + MINUTE;
      expect(await owner.lookAt(first)).toEqual([FAILING]);
      await owner.lookAt(first + HOUR);
      expect(resend.asks).toHaveLength(1);
      expect(await owner.messages()).toMatchObject([
        { kind: "failing", outcome: "refused", refusal: message },
      ]);
      resend.answer = undefined;
      app.switch = "working";
      await owner.tryNow();
      await owner.isOver();
      expect(await owner.lookAt(first + 2 * HOUR)).toEqual([WORKING_AGAIN]);
      expect(resend.sent.size).toBe(1);
    });

    test.each([
      [500, "application_error"],
      [429, "rate_limit_exceeded"],
    ])(
      "after an answer of %i %s Resend is asked again for the same email",
      async (status, name) => {
        const app = apps.add();
        app.switch = "failing";
        const owner = await openAccount(app.url);
        resend.answer = () =>
          resend.asks.length < 3
            ? { status, body: { statusCode: status, name, message: "Not now" } }
            : undefined;
        await owner.post();
        const first = (await owner.failing()) + MINUTE;
        expect(await owner.lookAt(first)).toEqual([FAILING]);
        await owner.lookAt(first + 30 * SECOND);
        expect(resend.asks).toHaveLength(1);
        await owner.lookAt(first + 31 * SECOND);
        expect(resend.asks).toHaveLength(2);
        expect(await owner.lastMessage()).toMatchObject({ outcome: null });
        await owner.lookAt(first + 62 * SECOND);
        expect(await owner.lastMessage()).toMatchObject({ outcome: "emailed" });
        expect(resend.asks).toHaveLength(3);
        expect(new Set(resend.asks.map(({ key }) => key)).size).toBe(1);
      },
    );

    test("the messages about an app go out in their order, also when Resend did not answer for the first one", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      resend.answer = () => ({ status: 503, body: {} });
      await owner.post();
      const first = (await owner.failing()) + MINUTE;
      expect(await owner.lookAt(first)).toEqual([FAILING]);
      resend.answer = undefined;
      app.switch = "working";
      await owner.tryNow();
      await owner.isOver();
      expect(await owner.lookAt(first + 10 * SECOND)).toEqual([WORKING_AGAIN]);
      expect(resend.sent.size).toBe(0);
      await owner.lookAt(first + 31 * SECOND);
      expect(
        [...resend.sent.values()].map(({ email }) => withoutLabel(email)),
      ).toEqual([FAILING, WORKING_AGAIN]);
    });

    test.each([
      [400, "validation_error", "API key is invalid"],
      [401, "validation_error", "API key is invalid"],
      [403, "suspended_api_key", "This key is suspended"],
      [
        403,
        "validation_error",
        "The `alerts.trycatchup.cloud` domain is not verified. Please, add and verify your domain.",
      ],
    ])(
      "while Resend answers %i %s to our key or domain the message says why it is not emailed, and it goes out once that works",
      async (status, name, message) => {
        const app = apps.add();
        app.switch = "failing";
        const owner = await openAccount(app.url);
        resend.answer = () => ({
          status,
          body: { statusCode: status, name, message },
        });
        const log = vi.spyOn(console, "error").mockReturnValue();
        await owner.post();
        const first = (await owner.failing()) + MINUTE;
        expect(await owner.lookAt(first)).toEqual([FAILING]);
        expect(await owner.lastMessage()).toMatchObject({
          outcome: null,
          refusal: message,
        });
        const logged = JSON.stringify(log.mock.calls);
        log.mockRestore();
        expect(logged).toContain("RESEND_API_KEY");
        expect(logged).toContain(message);
        expect(logged).not.toContain(PLAYED_API_KEY);

        resend.answer = undefined;
        await owner.lookAt(first + 31 * SECOND);
        expect(await owner.lastMessage()).toMatchObject({
          outcome: "emailed",
          refusal: null,
        });
        expect(resend.sent.size).toBe(1);
      },
    );

    test("an email that Resend gave no answer for in 23 hours is not asked for again, and is kept as not emailed", async () => {
      const app = apps.add();
      app.switch = "failing";
      const owner = await openAccount(app.url);
      resend.answer = () => ({ status: 503, body: {} });
      await owner.post();
      const first = (await owner.failing()) + MINUTE;
      expect(await owner.lookAt(first)).toEqual([FAILING]);
      await owner.lookAt(first + 23 * HOUR);
      expect(resend.asks).toHaveLength(2);
      await owner.lookAt(first + 23 * HOUR + MINUTE);
      expect(resend.asks).toHaveLength(2);
      expect(await owner.lastMessage()).toMatchObject({
        outcome: "refused",
        refusal: null,
      });
    });

    test("the messages of an outage say in the decided words what is true at that moment, in the owner's time zone", async () => {
      const app = apps.add();
      app.switch = "too slow";
      const owner = await openAccount(app.url, 30);
      const posters = {
        shopify: await owner.addPoster("shopify"),
        github: await owner.addPoster("github"),
      };
      for (let sent = 0; sent < 6; sent += 1) await owner.post();
      for (let sent = 0; sent < 5; sent += 1) await posters.shopify();
      for (let sent = 0; sent < 3; sent += 1) await posters.github();
      // The app takes its 10 seconds for each of them, all at once.
      await until(() => app.requests.length >= 14);
      await sleep(10_000);
      // The schedule looks every 10 seconds, and by then all three have been paused for 30 minutes.
      const first = (await owner.failing(14, 3)) + 30 * MINUTE + 10 * SECOND;
      expect(await owner.lookAt(first)).toHaveLength(1);
      const { startedAt } = await owner.outage();
      expect(await owner.lastMessage()).toMatchObject({
        subject: "[Action needed] Orders app is failing. 14 events are waiting",
        body: `Orders app has failed every delivery since ${inIndia(Number(startedAt), first)}, for 30 minutes now.

14 events are waiting: 6 from Stripe, 5 from Shopify, 3 from GitHub.
Last reply from the app: no answer within 10 seconds.

We are still trying every 5 minutes. When the app answers, we will send everything that is waiting. You do not need to re-send anything.

We will email you when it is working again.

Open Orders app in Catchup`,
      });
      const [ask] = resend.asks;
      expect(ask?.email.text).toMatch(
        new RegExp(
          `Open Orders app in Catchup: https://catchup.test/apps/${owner.appId}$`,
        ),
      );
      expect(ask?.email.html).toContain(
        `href="https://catchup.test/apps/${owner.appId}"`,
      );
      expect(ask?.email.html).toContain("Open Orders app in Catchup");

      expect(await owner.lookAt(first + DAY)).toEqual([STILL_FAILING]);
      expect((await owner.lastMessage()).body).toBe(
        `Orders app is still failing, since ${inIndia(Number(startedAt), first + DAY)}. 14 events are waiting.

That is 6 from Stripe, 5 from Shopify, 3 from GitHub.
Last reply from the app: no answer within 10 seconds.

We are still trying every 5 minutes. When the app answers, we will send everything that is waiting. You do not need to re-send anything.

We will email you when it is working again.

Open Orders app in Catchup`,
      );

      app.switch = "working";
      await owner.resume();
      await owner.isOver();
      expect(await owner.lookAt(first + 25 * HOUR)).toHaveLength(1);
      const { events } = await owner.outage();
      const since = Math.min(
        ...events.map(({ delivery }) => Number(delivery.finishedAt)),
      );
      expect(await owner.lastMessage()).toMatchObject({
        subject:
          "[Resolved] Orders app is working again. All 14 events delivered",
        body: `Orders app is working again since ${inIndia(since, first + 25 * HOUR)}. All 14 waiting events were delivered. Nothing needs you.

Open Orders app in Catchup`,
      });
      expect(resend.asks).toHaveLength(3);
    }, 40_000);
  });
});
