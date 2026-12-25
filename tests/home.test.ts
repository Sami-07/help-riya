import { setTimeout as sleep } from "node:timers/promises";
import { saveTimeZone } from "database/account";
import {
  pauseApp,
  resumeApp,
  tryAppNow,
  turnRouteOff,
  turnRouteOn,
} from "database/controls";
import { findHome, findStatusLine } from "database/home";
import { openQueue } from "database/open-queue";
import { countResendable, resendDeliveries } from "database/resend";
import { rules } from "database/rules";
import { afterAll, expect, test, vi } from "vitest";
import { apps, pool, prisma, runWorker, sendTo, until } from "./event-path.ts";
import { lookForMessagesAt } from "./look-for-messages.ts";

// As the dashboard has it.
const queue = openQueue(pool, "pgboss");
afterAll(() => queue.stop());

// One event fails alone without pausing its route, and quickly.
const QUICK_STUCK = {
  secondsBetweenTries: [0, 0, 0, 0],
  failuresInARowBeforePause: 100,
} satisfies Partial<typeof rules>;

const payment = (email: string) =>
  JSON.stringify({
    type: "payment_intent.succeeded",
    data: {
      object: {
        amount_received: 120_000,
        currency: "inr",
        receipt_email: email,
      },
    },
  });

/** Reads as it would be read this much later. */
async function later<T>(ms: number, read: () => Promise<T>) {
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + ms);
  try {
    return await read();
  } finally {
    clock.mockRestore();
  }
}

/** The time on a clock in India, 5 and a half hours ahead of UTC, as it is read this much later. */
function inIndia(at: Date | number | null | undefined, laterMs = 0) {
  const [then, now] = [Number(at), Date.now() + laterMs].map((moment) =>
    new Date(moment + 5.5 * 3_600_000).toISOString(),
  );
  const isToday = then?.slice(0, 10) === now?.slice(0, 10);
  return `${isToday ? "" : "yesterday "}${String(then?.slice(11, 16))}`;
}

/** An account in India with one app at each URL, and what its owner can read and press on Home. */
async function openHome(...urls: string[]) {
  const account = await sendTo(urls);
  const { accountId } = account;
  await saveTimeZone(prisma, accountId, "Asia/Kolkata");
  const { id: appId = "" } =
    (await prisma.app.findFirst({
      where: { accountId },
      orderBy: { id: "asc" },
    })) ?? {};
  const press = [prisma, queue, accountId, appId] as const;
  const home = () => findHome(prisma, accountId, "Asia/Kolkata");
  return {
    ...account,
    appId,
    home,
    /** The line on every other page. */
    line: () => findStatusLine(prisma, accountId),
    pause: () => pauseApp(...press),
    resume: () => resumeApp(...press),
    tryNow: () => tryAppNow(...press),
    /** Waits until the big sentence is this one. */
    says: (sentence: string) =>
      until(async () => (await home()).sentence === sentence),
    /** Presses "Re-send all" on the row of an app, and returns the count that the question states. */
    resendAll: async (appId: string) => {
      const selection = { filters: { state: "stuck" as const, appId } };
      const { apps, deliveryIds, askedAt } = await countResendable(
        prisma,
        accountId,
        selection,
      );
      await resendDeliveries(prisma, queue, accountId, deliveryIds, askedAt);
      return apps.map(({ app, count }) => [app.name, count]);
    },
  };
}

const DAY_MS = 86_400_000;
// Its owner has no sender that tells about code.
const NOT_LINKED = {
  form: "not_linked",
  line: "Link this app to its code to see what shipped before this",
  earlier: [],
  repositories: [],
};
const QUIET = { needsYou: [], happeningNow: [], handled: [] };

test("with nothing wrong Home says that nothing needs her and counts the events of the last 24 hours", async () => {
  const app = apps.add();
  const owner = await openHome(app.url);
  const stranger = await openHome(app.url);
  expect(await owner.home()).toEqual({
    ...QUIET,
    sentence: "Nothing needs you.",
    under: "No events arrived in the last 24 hours. No app failed.",
  });

  await owner.post();
  await owner.post();
  expect((await owner.home()).under).toBe(
    "0 of 2 events from the last 24 hours were delivered, 2 are on their way. No app failed.",
  );
  await runWorker();
  await owner.finished();
  expect(await owner.home()).toEqual({
    ...QUIET,
    sentence: "Nothing needs you.",
    under: "All 2 events from the last 24 hours were delivered. No app failed.",
  });
  expect(await owner.line()).toEqual({
    tone: "good",
    text: "Nothing needs you",
    events: 2,
  });
  expect((await later(DAY_MS, owner.home)).under).toBe(
    "No events arrived in the last 24 hours. No app failed.",
  );
  expect((await later(DAY_MS, owner.line)).events).toBe(0);
  await stranger.post();
  await stranger.finished();
  expect((await stranger.home()).under).toBe(
    "The 1 event from the last 24 hours was delivered. No app failed.",
  );
});

test("stuck events need her, one row per app, until they are re-sent", async () => {
  const [orders, stock] = [apps.add(), apps.add()];
  const owner = await openHome(orders.url, stock.url);
  orders.answer = ({ body }) =>
    body.includes("asha") ? { status: 500 } : { status: 200 };
  stock.answer = ({ body }) =>
    body.includes("kavya") ? { status: 422 } : { status: 200 };
  await runWorker(QUICK_STUCK);
  await owner.post(payment("asha@shop.in"));
  await owner.finished();
  expect(await owner.home()).toMatchObject({
    sentence: "1 event needs you.",
    needsYou: [
      {
        title: "1 event to Orders app",
        facts: ["Failed 5 times. Last reply: 500 Internal Server Error."],
      },
    ],
  });
  await owner.post(payment("asha.rao@shop.in"));
  await owner.post(payment("arjun@shop.in"));
  await owner.finished();
  expect(await owner.home()).toEqual({
    ...QUIET,
    sentence: "2 events need you.",
    under: "Nothing else happened in the last 24 hours.",
    needsYou: [
      {
        kind: "stuck",
        app: { id: owner.appId, name: "Orders app" },
        title: "2 events to Orders app",
        facts: ["Failed 5 times each. Last reply: 500 Internal Server Error."],
        stuck: 2,
        events: [
          expect.objectContaining({
            title: "Payment of ₹1,200 succeeded",
            customer: "asha.rao@shop.in",
          }),
          expect.objectContaining({ customer: "asha@shop.in" }),
        ],
      },
    ],
  });

  expect(await owner.line()).toEqual({
    tone: "trouble",
    text: "2 stuck events",
    events: 3,
  });

  await owner.post(payment("kavya@shop.in"));
  await owner.finished();
  expect(await owner.home()).toMatchObject({
    sentence: "3 events need you.",
    needsYou: [
      { title: "2 events to Orders app" },
      {
        title: "1 event to Orders app",
        facts: ["Failed 5 times. Last reply: 422 Unprocessable Entity."],
      },
    ],
  });

  orders.answer = undefined;
  stock.answer = undefined;
  expect(await owner.resendAll(owner.appId)).toEqual([["Orders app", 2]]);
  await owner.finished();
  expect((await owner.home()).sentence).toBe("1 event needs you.");
  const { needsYou } = await owner.home();
  await owner.resendAll(needsYou[0]?.app.id ?? "");
  await owner.finished();
  expect(await owner.home()).toEqual({
    ...QUIET,
    sentence: "Nothing needs you.",
    under: "All 4 events from the last 24 hours were delivered. No app failed.",
  });
});

test("a stuck event of a sender she turned off cannot be re-sent, so it does not need her", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openHome(app.url);
  await runWorker(QUICK_STUCK);
  await owner.post();
  await owner.says("1 event needs you.");
  const { senderId } = await owner.routeTo(app.url);
  await turnRouteOff(prisma, queue, owner.accountId, owner.appId, senderId);
  expect(await owner.home()).toEqual({
    ...QUIET,
    sentence: "Nothing needs you.",
    under:
      "The 1 event from the last 24 hours was not delivered. No app failed.",
  });
  expect((await owner.line()).text).toBe("Nothing needs you");
});

test("the Stuck row lists only the events that need her, not newer ones of a sender she turned off", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openHome(app.url);
  const postFromShopify = await owner.addPoster("shopify");
  await runWorker(QUICK_STUCK);
  await owner.post(payment("asha@shop.in"));
  await owner.finished();
  await postFromShopify("{}", { "x-shopify-topic": "orders/paid" });
  await owner.says("2 events need you.");
  const off = (await owner.routesTo(app.url)).at(-1)?.senderId ?? "";
  await turnRouteOff(prisma, queue, owner.accountId, owner.appId, off);
  expect(await owner.home()).toMatchObject({
    sentence: "1 event needs you.",
    needsYou: [
      {
        title: "1 event to Orders app",
        facts: [
          "Failed 5 times. Last reply: 500 Internal Server Error.",
          "1 more is from a sender you turned off, so it can't be re-sent until you turn the sender on again.",
        ],
        stuck: 1,
        events: [{ customer: "asha@shop.in" }],
      },
    ],
  });
});

test("one event that is stuck on its way to two apps is one event that needs her", async () => {
  const urls = [apps.add(), apps.add()].map((app) => {
    app.switch = "failing";
    return app.url;
  });
  const owner = await openHome(...urls);
  await runWorker(QUICK_STUCK);
  await owner.post();
  await owner.finished();
  const { sentence, needsYou } = await owner.home();
  expect(sentence).toBe("1 event needs you.");
  expect(needsYou).toMatchObject([{ stuck: 1 }, { stuck: 1 }]);
  expect((await owner.line()).text).toBe("1 stuck event");
});

test("without an app Home says that events only go out from when she adds one", async () => {
  const owner = await openHome();
  await owner.post();
  expect(await owner.home()).toEqual({
    ...QUIET,
    sentence: "No apps yet.",
    under: "Events are saved, and sent on from when you add an app.",
  });
  expect(await owner.line()).toEqual({
    tone: "warn",
    text: "No apps yet",
    events: 1,
  });
});

test("after Resume Home does not say that the app answers before it has", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openHome(app.url);
  await runWorker({
    secondsBetweenTries: [1, 2, 3, 3],
    secondsBetweenChecks: 600,
  });
  await owner.post();
  await owner.says("Orders app is failing.");
  await owner.resume();
  const resumedAt = Date.now();
  const { open } = await owner.outagesOf(app.url);
  expect(open?.recoveredAt).toBeNull();
  expect(await owner.home()).toEqual({
    ...QUIET,
    sentence: "Nothing needs you.",
    under: "Orders app was failing, and we are trying it again.",
    happeningNow: [
      {
        kind: "trying_again",
        app: { id: owner.appId, name: "Orders app" },
        title: "Orders app",
        facts: [
          `Since ${inIndia(resumedAt)} we are sending again what waited. We don't know yet if the app works.`,
        ],
        outageId: open?.id,
        waited: 1,
        delivered: 0,
        stuck: 0,
        waiting: 1,
      },
    ],
  });
  app.switch = "working";
  await owner.finished();
  const { delivery } = await owner.onlyDelivery();
  const [over] = (await owner.outagesOf(app.url)).last24Hours;
  expect(over?.recoveredAt).toEqual(delivery.tries.at(-1)?.finishedAt);
  // She pressed Resume, so it was not handled without her.
  expect(await owner.home()).toMatchObject({
    under: "One failure in the last 24 hours is over.",
    happeningNow: [],
    handled: [{ status: "Recovered", isWithoutYou: false }],
  });
}, 30_000);

test("an outage that ended with her own Try now was not handled without her", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openHome(app.url);
  await runWorker({
    secondsBetweenTries: [0, 0, 0, 0],
    secondsBetweenChecks: 600,
  });
  await owner.post();
  await owner.says("Orders app is failing.");
  app.switch = "working";
  await owner.tryNow();
  await owner.finished();
  expect(await owner.home()).toMatchObject({
    sentence: "Nothing needs you.",
    under: "One failure in the last 24 hours is over.",
    handled: [{ status: "Recovered", isWithoutYou: false }],
  });
});

test("an outage in which one sender got through and she turned the other off ended, and was not handled without her", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openHome(app.url);
  const postFromShopify = await owner.addPoster("shopify");
  await runWorker({
    secondsBetweenTries: [0, 0, 0, 0],
    secondsBetweenChecks: 1,
  });
  const arePaused = async (paused: number) =>
    until(
      async () =>
        (await owner.routesTo(app.url)).filter(
          ({ state }) => state === "paused",
        ).length === paused,
    );
  await owner.post("from Stripe");
  await postFromShopify("from Shopify");
  await arePaused(2);
  app.answer = ({ body }) => ({
    status: body.toString() === "from Stripe" ? 200 : 500,
  });
  await arePaused(1);
  const off = (await owner.routesTo(app.url)).at(-1)?.senderId ?? "";
  await turnRouteOff(prisma, queue, owner.accountId, owner.appId, off);
  await owner.finished();
  expect(await owner.home()).toMatchObject({
    under: "One failure in the last 24 hours is over.",
    happeningNow: [],
    // The other one was not sent.
    handled: [
      {
        status: "Ended",
        isWithoutYou: false,
        waited: 2,
        delivered: 1,
        stuck: 0,
      },
    ],
  });
});

test("a failing sender that she turned off and on again does not hide that the app answers the other one", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openHome(app.url);
  const postFromShopify = await owner.addPoster("shopify");
  await runWorker({
    secondsBetweenTries: [0, 0, 0, 0],
    secondsBetweenChecks: 1,
  });
  await owner.post("first");
  await postFromShopify();
  await until(async () =>
    (await owner.routesTo(app.url)).every(({ state }) => state === "paused"),
  );
  await owner.post("second");
  const shopify = (await owner.routesTo(app.url)).at(-1)?.senderId ?? "";
  const press = [owner.accountId, owner.appId, shopify] as const;
  await turnRouteOff(prisma, queue, ...press);
  await turnRouteOn(prisma, queue, ...press);
  let answered = 0;
  app.answer = () => ({
    status: 200,
    afterMs: (answered += 1) === 1 ? 0 : 2_000,
  });
  await until(
    async () => (await owner.home()).happeningNow[0]?.kind !== "failing",
  );
  expect((await owner.home()).happeningNow).toMatchObject([
    { kind: "sending_again", waited: 3, delivered: 1, waiting: 1 },
  ]);
  await owner.finished();
});

test("an app she paused herself needs her as well, and stuck events beside it are a second thing", async () => {
  const app = apps.add();
  app.answer = ({ body }) => ({
    status: body.toString() === "bad" ? 500 : 200,
  });
  const owner = await openHome(app.url);
  await runWorker(QUICK_STUCK);
  await owner.pause();
  const pausedAt = Date.now();
  const paused = {
    kind: "paused",
    app: { id: owner.appId, name: "Orders app" },
    title: "Orders app",
    facts: [`No events waiting. You paused it at ${inIndia(pausedAt)}.`],
    waiting: 0,
  };
  expect(await owner.home()).toEqual({
    ...QUIET,
    sentence: "1 thing needs you.",
    under: "Nothing else happened in the last 24 hours.",
    needsYou: [paused],
  });

  await owner.resume();
  await owner.post("bad");
  await owner.says("1 event needs you.");
  await owner.pause();
  for (const body of ["1", "2"]) await owner.post(body);
  const both = await owner.home();
  expect(both).toMatchObject({
    sentence: "2 things need you.",
    needsYou: [
      { kind: "stuck", title: "1 event to Orders app" },
      { kind: "paused", waiting: 2 },
    ],
  });
  expect((await owner.line()).text).toBe(
    "1 stuck event, Orders app paused by you",
  );
  expect(both.needsYou[1]?.facts).toEqual([
    `2 events waiting. You paused it at ${inIndia(Date.now())}.`,
  ]);
  await owner.resume();
  await owner.says("1 event needs you.");
  await owner.finished();
}, 30_000);

test("an app that we stopped checking needs her until she resumes it", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openHome(app.url);
  await runWorker({
    secondsBetweenTries: [0, 0, 0, 0],
    secondsBetweenChecks: 1,
    checkingStopsAfterSeconds: 2,
  });
  await owner.post();
  await owner.says("1 thing needs you.");
  await owner.post();
  const { needsYou, happeningNow, handled } = await later(
    3 * DAY_MS,
    owner.home,
  );
  expect(needsYou).toEqual([
    {
      kind: "stopped",
      app: { id: owner.appId, name: "Orders app" },
      title: "Orders app has failed for 3 days",
      facts: [
        "We have stopped trying. 2 events are saved. Press Resume when the app is fixed.",
        "Last reply: 500 Internal Server Error.",
      ],
      code: NOT_LINKED,
      waiting: 2,
      outageId: (await owner.outagesOf(app.url)).open?.id,
    },
  ]);
  expect([happeningNow, handled]).toEqual([[], []]);
  expect(await owner.line()).toMatchObject({
    tone: "trouble",
    text: "Orders app has failed and we stopped trying",
  });
  app.switch = "working";
  await owner.resume();
  await owner.says("Nothing needs you.");
  await owner.finished();
}, 30_000);

test("a sender we stopped trying needs her, also while we still try another one of the same app", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openHome(app.url);
  const postFromGitHub = await owner.addPoster("github");
  await runWorker({
    secondsBetweenTries: [0, 0, 0, 0],
    secondsBetweenChecks: 1,
    checkingStopsAfterSeconds: 7,
  });
  await owner.post();
  await owner.says("Orders app is failing.");
  await sleep(4_000);
  await postFromGitHub("{}", { "x-github-event": "push" });
  await owner.says("1 thing needs you.");
  const [home, line] = await Promise.all([owner.home(), owner.line()]);
  expect(home).toMatchObject({
    // It does not promise to send Stripe's events when the app answers.
    under: "Orders app is failing.",
    needsYou: [
      {
        kind: "stopped",
        facts: [
          "We have stopped trying Stripe. 1 event is saved. Press Resume when the app is fixed.",
          "Last reply: 500 Internal Server Error.",
        ],
        code: null,
        waiting: 1,
      },
    ],
    happeningNow: [{ kind: "failing", code: NOT_LINKED, waiting: 1 }],
  });
  expect(line).toMatchObject({
    tone: "trouble",
    text: "Orders app is failing and we stopped trying Stripe",
  });
  app.switch = "working";
  await owner.resume();
  await owner.finished();
}, 30_000);

test("a failing app says since when, how often we try and when the message goes out, and needs nothing from her yet", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openHome(app.url);
  await runWorker({ secondsBetweenTries: [0, 0, 0, 0] });
  await owner.post();
  await owner.says("Orders app is failing.");
  await owner.post();
  const { open } = await owner.outagesOf(app.url);
  const since = inIndia(open?.startedAt);
  const dueAt = inIndia(Number(open?.pausedAt) + 30 * 60_000, 30 * 60_000);
  expect(await owner.home()).toEqual({
    ...QUIET,
    sentence: "Orders app is failing.",
    under: "You don't need to do anything yet.",
    happeningNow: [
      {
        kind: "failing",
        app: { id: owner.appId, name: "Orders app" },
        title: "Orders app",
        facts: [
          `Failing since ${since}. We try again every minute. If it is still failing at ${dueAt}, we will email you.`,
          "2 events waiting. Last reply: 500 Internal Server Error.",
        ],
        code: NOT_LINKED,
        waiting: 2,
        outageId: open?.id,
        isTold: false,
        isBeingTried: false,
        lastReplyAt: expect.any(String) as string,
      },
    ],
  });
  const firstFact = async () => (await owner.home()).happeningNow[0]?.facts[0];
  expect(await later(29 * 60_000, firstFact)).toContain("every minute.");
  // The worker of this test has not sent the message that is due by then.
  expect((await later(31 * 60_000, owner.home)).under).toBe(
    "You don't need to do anything yet.",
  );
  expect(await later(31 * 60_000, firstFact)).toBe(
    `Failing since ${inIndia(open?.startedAt, 31 * 60_000)}. We try again every 5 minutes. We will email you in a moment.`,
  );

  const { emailsPerAccount } = rules;
  rules.emailsPerAccount = 0;
  try {
    expect(await firstFact()).toContain("we will post a message here.");
  } finally {
    rules.emailsPerAccount = emailsPerAccount;
  }
  await prisma.account.update({
    where: { id: owner.accountId },
    data: { hasRealInbox: false },
  });
  expect(await firstFact()).toBe(
    `Failing since ${since}. We try again every minute. If it is still failing at ${dueAt}, we will post a message here.`,
  );

  // The reply to Try now takes a moment, and the row says so meanwhile.
  app.answer = () => ({ status: 500, afterMs: 700 });
  await owner.tryNow();
  const isBeingTried = async () =>
    (await owner.home()).happeningNow.some(
      (row) => row.kind === "failing" && row.isBeingTried,
    );
  const lastReplyAt = async () =>
    (await owner.home()).happeningNow.map(
      (row) => row.kind === "failing" && row.lastReplyAt,
    );
  const before = await lastReplyAt();
  await until(isBeingTried);
  await until(async () => !(await isBeingTried()));
  expect(await lastReplyAt()).not.toEqual(before);
}, 30_000);

test("the row of a failing app says when we emailed her, and a stuck event or a second app changes the sentence", async () => {
  const [orders, stock] = [apps.add(), apps.add()];
  orders.switch = "failing";
  const owner = await openHome(orders.url, stock.url);
  await runWorker({
    secondsBetweenTries: [0, 0, 0, 0],
    secondsBetweenChecks: 600,
  });
  await owner.post();
  await owner.says("Orders app is failing.");
  expect((await owner.home()).under).toBe("You don't need to do anything yet.");
  expect(await owner.line()).toEqual({
    tone: "warn",
    text: "Orders app is failing. Nothing needs you yet",
    events: 1,
  });
  await lookForMessagesAt(Date.now() + 31 * 60_000);
  // The message says "Action needed", so Home says the same as its text.
  const [told] = await owner.messages();
  const whatNext =
    "When the app answers, we will send everything that is waiting. You do not need to re-send anything.";
  expect(told).toMatchObject({
    subject: "[Action needed] Orders app is failing. 1 event is waiting",
    body: expect.stringContaining(whatNext) as string,
  });
  expect((await owner.home()).under).toBe(whatNext);
  expect((await owner.line()).text).toBe("Orders app is failing");
  const firstFact = async () => (await owner.home()).happeningNow[0]?.facts[0];
  const [message] = await owner.messages();
  expect(await later(32 * 60_000, firstFact)).toMatch(
    new RegExp(
      `minutes\\. We emailed you (yesterday )?at ${inIndia(message?.createdAt, 32 * 60_000).slice(-5)}\\.$`,
    ),
  );

  stock.switch = "failing";
  await owner.post();
  await owner.says("2 apps are failing.");
  // One of the two has been written about.
  expect((await owner.home()).under).toBe(
    "When an app answers, we will send everything that is waiting for it. You do not need to re-send anything.",
  );
  expect((await owner.home()).happeningNow).toHaveLength(2);
  await owner.pause();
  expect(await owner.home()).toMatchObject({
    sentence: "1 thing needs you.",
    under: "Orders app is failing.",
    needsYou: [{ kind: "paused" }],
    happeningNow: [{ kind: "failing" }],
  });
  expect(await owner.line()).toMatchObject({
    tone: "trouble",
    text: "Orders app paused by you",
  });
}, 30_000);

test("an outage that is over is one row with how long the app failed, whose events waited and what became of them", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openHome(app.url);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
  });
  await owner.post(payment("asha@shop.in"));
  await owner.says("Orders app is failing.");
  for (const who of ["bad", "arjun", "asha"])
    await owner.post(payment(`${who}@shop.in`));
  app.answer = ({ body }) => ({ status: body.includes("bad") ? 500 : 200 });
  // It answers again, and one event that waited is still being tried.
  await until(
    async () => (await owner.outagesOf(app.url)).open?.delivered === 3,
  );
  const { open } = await owner.outagesOf(app.url);
  const { startedAt = new Date(), recoveredAt = null } = open ?? {};
  const [firstTry] = (await owner.events())[0]?.deliveries[0]?.tries ?? [];
  expect(startedAt).toEqual(firstTry?.startedAt);
  expect(await owner.home()).toEqual({
    ...QUIET,
    sentence: "Nothing needs you.",
    under: "Orders app answers again, and we are sending what waited.",
    happeningNow: [
      {
        kind: "sending_again",
        app: { id: owner.appId, name: "Orders app" },
        title: "Orders app",
        facts: [
          `Answers again since ${inIndia(recoveredAt)}. We are sending what waited.`,
        ],
        outageId: open?.id,
        waited: 4,
        delivered: 3,
        stuck: 0,
        waiting: 1,
      },
    ],
  });

  // A success between its failures keeps the route from being paused again.
  while ((await owner.home()).handled.length === 0) {
    await owner.post(payment("good@shop.in"));
    await sleep(200);
  }
  await owner.finished();
  const home = await owner.home();
  const lastedMs = Number(recoveredAt) - startedAt.getTime();
  expect(home).toMatchObject({
    sentence: "1 event needs you.",
    under: "One failure in the last 24 hours was handled without you.",
    happeningNow: [],
  });
  expect(home.handled).toEqual([
    {
      kind: "recovered",
      app: { id: owner.appId, name: "Orders app" },
      status: "Recovered",
      title: `Orders app failed for ${String(Math.round(lastedMs / 1000))} seconds`,
      facts: [
        `${inIndia(startedAt)} to ${inIndia(recoveredAt).slice(-5)}, 3 customers`,
      ],
      waited: 4,
      delivered: 3,
      stuck: 1,
      stillStuck: 1,
      isWithoutYou: true,
      outages: [expect.objectContaining({ id: open?.id, waited: 4 })],
    },
  ]);
  // The last event got stuck seconds after the app answered again.
  const [over] = (await owner.outagesOf(app.url)).last24Hours;
  expect(Number(over?.endedAt) - Number(over?.recoveredAt)).toBeGreaterThan(
    2_000,
  );

  // The outage goes on saying that it was stuck, and that it is not any more.
  app.answer = undefined;
  app.switch = "working";
  await owner.resendAll(owner.appId);
  await owner.finished();
  expect(await owner.home()).toMatchObject({
    sentence: "Nothing needs you.",
    handled: [{ waited: 4, delivered: 3, stuck: 1, stillStuck: 0 }],
  });
  expect(await later(DAY_MS, owner.home)).toMatchObject(QUIET);
}, 40_000);

test("an app that failed 6 times is one sentence with the six times", async () => {
  const app = apps.add();
  const owner = await openHome(app.url);
  await runWorker({
    secondsBetweenTries: [0, 0, 0, 0],
    secondsBetweenChecks: 1,
  });
  for (let time = 1; time <= 6; time += 1) {
    app.switch = "failing";
    await owner.post(payment(`customer${String(time % 2)}@shop.in`));
    await owner.says("Orders app is failing.");
    app.switch = "working";
    await owner.says("Nothing needs you.");
    await until(async () => (await owner.home()).happeningNow.length === 0);
  }
  const { sentence, under, handled } = await owner.home();
  expect(sentence).toBe("Nothing needs you.");
  expect(under).toBe(
    "6 failures in the last 24 hours were handled without you.",
  );
  const [row, ...others] = handled;
  expect(others).toEqual([]);
  expect(row).toMatchObject({
    facts: ["2 customers"],
    waited: 6,
    delivered: 6,
    stuck: 0,
    isWithoutYou: true,
  });
  const outages = (await owner.outagesOf(app.url)).last24Hours.toReversed();
  const lastedMs = outages.reduce((sum, one) => sum + one.lastedMs, 0);
  expect(row?.title).toBe(
    `Orders app failed 6 times in the last 24 hours, for ${String(Math.round(lastedMs / 1000))} seconds in total.`,
  );
  expect(row?.outages).toEqual(
    outages.map(({ id, startedAt, recoveredAt, lastedMs }) => ({
      id,
      when: `${inIndia(startedAt)} to ${inIndia(recoveredAt).slice(-5)}`,
      lasted: expect.stringMatching(
        new RegExp(`^${String(Math.round(lastedMs / 1000))} seconds?$`),
      ) as string,
      waited: 1,
      delivered: 1,
      stuck: 0,
      stillStuck: 0,
    })),
  );
  // The first of them began more than 24 hours ago and ended less than 24 hours ago.
  const [first] = outages;
  const between = (Number(first?.startedAt) + Number(first?.endedAt)) / 2;
  const nextDay = await later(between + DAY_MS - Date.now(), owner.home);
  expect(nextDay.handled[0]?.title).toMatch(
    /^Orders app failed 6 times, for \d+ seconds in total\.$/,
  );
}, 60_000);

test("an outage that ended because she turned the sender off is not called recovered", async () => {
  const app = apps.add();
  app.switch = "failing";
  const owner = await openHome(app.url);
  await runWorker({ secondsBetweenTries: [0, 0, 0, 0] });
  await owner.post();
  await owner.says("Orders app is failing.");
  const { senderId } = await owner.routeTo(app.url);
  await turnRouteOff(prisma, queue, owner.accountId, owner.appId, senderId);
  expect(await owner.home()).toMatchObject({
    sentence: "Nothing needs you.",
    under: "One failure in the last 24 hours is over.",
    happeningNow: [],
    handled: [
      {
        status: "Ended",
        waited: 1,
        delivered: 0,
        stuck: 0,
        isWithoutYou: false,
      },
    ],
  });
});
