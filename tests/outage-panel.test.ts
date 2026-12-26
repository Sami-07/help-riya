import { setTimeout as sleep } from "node:timers/promises";
import { saveTimeZone } from "database/account";
import {
  pauseApp,
  resumeApp,
  tryAppNow,
  turnRouteOff,
  turnRouteOn,
} from "database/controls";
import { findEventPanel } from "database/event-panel";
import {
  countEventsByState,
  findEvents,
  findNewerAndOlder,
} from "database/events";
import { openQueue } from "database/open-queue";
import {
  findBesideInOutage,
  findOutageApp,
  findOutageTimes,
} from "database/outage";
import { findOutagePanel } from "database/outage-panel";
import { countResendable, countTicked, resendCounted } from "database/resend";
import { rules } from "database/rules";
import { afterAll, expect, test } from "vitest";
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

// As the dashboard has it.
const queue = openQueue(pool, "pgboss");
afterAll(() => queue.stop());

const QUICK = {
  secondsBetweenTries: [0, 0, 0, 0],
  secondsBetweenChecks: 1,
};

const payment = (email?: string) =>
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

/** An account in India with an app that fails, and the panel of its only outage. */
async function openPanel(...others: string[]) {
  const app = apps.add();
  app.switch = "failing";
  const account = await sendTo([app.url, ...others]);
  const { accountId } = account;
  await saveTimeZone(prisma, accountId, "Asia/Kolkata");
  const { id: appId } = await prisma.app.findFirstOrThrow({
    where: { accountId, url: app.url },
  });
  const press = [prisma, queue, accountId, appId] as const;
  const panel = async (eventsAtMost = 50) => {
    const [{ id } = { id: "" }] = (await account.outagesOf(app.url))
      .last24Hours;
    const found = await findOutagePanel(
      prisma,
      accountId,
      id,
      "Asia/Kolkata",
      eventsAtMost,
    );
    if (!found) throw new Error("There is no panel");
    return found;
  };
  return {
    ...account,
    app,
    appId,
    panel,
    steps: async () => (await panel()).steps.map(({ text }) => text),
    pause: () => pauseApp(...press),
    resume: () => resumeApp(...press),
    tryNow: () => tryAppNow(...press),
    isFailing: () =>
      until(async () => (await account.outagesOf(app.url)).open !== null),
    isOver: () =>
      until(async () => {
        const { open, last24Hours } = await account.outagesOf(app.url);
        return open === null && last24Hours.length > 0;
      }),
  };
}

/** The time on a clock in India, 5 and a half hours ahead of UTC, without its day. */
const inIndia = (at: Date | null | undefined) =>
  new Date(Number(at) + 5.5 * 3_600_000).toISOString().slice(11, 16);

const PAUSED =
  "3 failed tries in a row. We paused Stripe → Orders app and started holding its events.";
const FAILED =
  "We tried Stripe → Orders app again. The app's reply: 500 Internal Server Error.";
const ANSWERED =
  "We tried Stripe → Orders app again. The app's reply: 200 OK. The events we held started going out.";
const FIRST =
  "First failed try. Orders app replied: 500 Internal Server Error.";

test("the panel of an outage that is over shows its four numbers, the last reply, the steps and the events", async () => {
  const owner = await openPanel();
  await runWorker(QUICK);
  await owner.post(payment("asha@shop.in"));
  await owner.isFailing();
  const open = await owner.panel();
  const { startedAt } = open;
  expect(open).toMatchObject({
    title: `Orders app: ${inIndia(startedAt)} to now`,
    summary: `Failing since ${inIndia(startedAt)}. We try again every minute.`,
    openAll: "Open it in Events",
    waited: 1,
    delivered: 0,
    message: expect.stringMatching(
      /^If it is still failing at \d\d:\d\d, we will email you\.$/,
    ) as string,
  });
  for (const email of ["asha@shop.in", undefined])
    await owner.post(payment(email));
  await until(
    async () => (await owner.steps())[2]?.includes(" again 3 times") ?? false,
  );
  owner.app.switch = "working";
  await owner.finished();
  await owner.isOver();

  const panel = await owner.panel();
  expect(panel).toMatchObject({
    app: { id: owner.appId, name: "Orders app" },
    title: `Orders app: ${inIndia(startedAt)} to ${inIndia(panel.recoveredAt)}`,
    summary: expect.stringMatching(
      /^Orders app failed for \d+ seconds?\.$/,
    ) as string,
    openAll: "Open all 3 in Events",
    waited: 3,
    delivered: 3,
    stuck: 0,
    resentSince: "",
    customers: {
      known: 1,
      eventsWithNoEmail: 1,
      sentence:
        "3 events waited. They belong to at least 1 customer. 1 event has no email, so we can't tell whose it is.",
    },
    lastReply: "500 Internal Server Error",
    message:
      "No email was sent about it, because it ended before your 30 minutes were up.",
  });
  const steps = await owner.steps();
  // However often we tried, the same failure over and over is one step.
  expect(steps).toEqual([
    FIRST,
    PAUSED,
    expect.stringMatching(
      /^We tried Stripe → Orders app again \d+ times, until (yesterday )?\d\d:\d\d\. The app's reply each time: 500 Internal Server Error\.$/,
    ),
    ANSWERED,
    "All 3 waiting events delivered.",
  ]);
  // The newest first.
  expect(panel.events).toMatchObject([
    { customer: "no email in this event" },
    { customer: "asha@shop.in" },
    {
      title: "Payment of ₹1,200 succeeded",
      customer: "asha@shop.in",
      state: "delivered",
      isSendingAgain: false,
    },
  ]);
  const [first] = panel.events;
  expect(
    await findEventPanel(prisma, owner.accountId, first?.id ?? "", "UTC"),
  ).toMatchObject({ id: first?.id });

  // The numbers stay whole when only the first events are read.
  const short = await owner.panel(2);
  expect(short).toMatchObject({ waited: 3, customers: panel.customers });
  expect(short.events).toEqual(panel.events.slice(0, 2));
  // From the last one that was read it goes on to the older ones.
  const [newest, second, oldest] = panel.events.map(({ id }) => id);
  const beside = (eventId = "") =>
    findBesideInOutage(prisma, panel.id, eventId);
  expect(await beside(second)).toEqual({
    place: 2,
    count: 3,
    newer: newest,
    older: oldest,
  });
  expect(await beside(oldest)).toMatchObject({ newer: second, older: null });
  expect(await beside(panel.id)).toBeNull();

  const stranger = await sendTo([]);
  expect(
    await findOutagePanel(prisma, stranger.accountId, panel.id, "UTC", 50),
  ).toBeNull();
}, 30_000);

test("the steps of two senders that fail in turn are told once for each, with every reply", async () => {
  const owner = await openPanel();
  const postFromShopify = await owner.addPoster("shopify");
  await runWorker(QUICK);
  await owner.post();
  await postFromShopify();
  await owner.isFailing();
  const tried = async () =>
    (await owner.steps()).filter((text) => text.startsWith("We tried"));
  await until(
    async () =>
      (await tried()).filter((text) => /again [3-9] times/.test(text))
        .length === 2,
  );
  owner.app.answer = () => ({ status: 503 });
  await until(async () => (await tried()).length === 4);
  expect(
    (await tried()).map((text) =>
      text.replace(/ \d+ times, until .*\d\d\./, ""),
    ),
  ).toEqual(
    expect.arrayContaining([
      "We tried Stripe → Orders app again The app's reply each time: 500 Internal Server Error.",
      "We tried Shopify → Orders app again The app's reply each time: 500 Internal Server Error.",
    ]),
  );
  owner.app.answer = undefined;
  owner.app.switch = "working";
  await owner.finished();
  await owner.isOver();
}, 30_000);

test("the panel knows which of the stuck events can still be re-sent", async () => {
  const owner = await openPanel();
  await runWorker({ ...QUICK, secondsBetweenTries: [1, 1, 1, 1] });
  await owner.post(payment("good@shop.in"));
  await owner.isFailing();
  await owner.post(payment("bad@shop.in"));
  // It answers again, and one event that waited gets stuck.
  owner.app.answer = ({ body }) => ({
    status: body.includes("bad") ? 503 : 200,
  });
  // A success between its failures keeps the route from being paused again.
  while ((await owner.outagesOf(owner.app.url)).open) {
    await owner.post(payment("good@shop.in"));
    await sleep(200);
  }
  await owner.finished();
  const bad = (await owner.events()).find(
    ({ customerEmail }) => customerEmail === "bad@shop.in",
  );
  expect(await owner.panel()).toMatchObject({
    stuck: 1,
    stillStuck: 1,
    resendable: [bad?.id],
    resentSince: "",
  });
  const { waited, delivered, lastReply } = await owner.panel();
  // Which of the two events was tried last while the app was paused is not always the same.
  const reply = `${lastReply === "503 Service Unavailable" ? "the same" : "a different"} reply: 503 Service Unavailable`;
  const became = `${String(delivered)} of ${String(waited)} delivered. 1 kept failing with ${reply}.`;
  const lastSteps = async () => (await owner.steps()).slice(-2);
  expect(await lastSteps()).toEqual([
    became,
    "1 event had failed 5 times. We stopped trying it.",
  ]);
  await lookForMessagesAt(Date.now());
  expect(await lastSteps()).toEqual([
    became,
    "1 event had failed 5 times. We stopped trying it and messaged you.",
  ]);
  // While its sender is off for the app, a re-send would leave it out.
  const { senderId } = await owner.routeTo(owner.app.url);
  await turnRouteOff(prisma, queue, owner.accountId, owner.appId, senderId);
  expect(await owner.panel()).toMatchObject({
    stuck: 1,
    stillStuck: 1,
    resendable: [],
  });
  await turnRouteOn(prisma, queue, owner.accountId, owner.appId, senderId);
  owner.app.answer = undefined;
  owner.app.switch = "working";
  const { id } = await countResendable(prisma, owner.accountId, {
    filters: { state: "stuck", appId: owner.appId },
    eventIds: [bad?.id ?? ""],
  });
  await resendCounted(prisma, queue, owner.accountId, id);
  await owner.finished();
  const panel = await owner.panel();
  // The numbers stay those of the outage, and each event says how it is now.
  expect(panel).toMatchObject({
    stuck: 1,
    stillStuck: 0,
    resendable: [],
    resentSince: "1 of them was re-sent since: 1 delivered.",
  });
  expect(panel.events.find(({ id }) => id === bad?.id)).toMatchObject({
    state: "delivered",
    isSendingAgain: false,
  });
}, 30_000);

test("the events that waited in an outage can go to another app as well, and no others go with them", async () => {
  const other = apps.add();
  const owner = await openPanel(other.url);
  owner.app.switch = "working";
  await runWorker(QUICK);
  await owner.post(payment("before@shop.in"));
  await owner.finished();
  owner.app.switch = "failing";
  await owner.post(payment("first@shop.in"));
  await owner.isFailing();
  await owner.post(payment("second@shop.in"));
  owner.app.switch = "working";
  await owner.finished();
  await owner.isOver();

  const { id: outageId } = await owner.panel();
  const { id: otherId } = await prisma.app.findFirstOrThrow({
    where: { accountId: owner.accountId, url: other.url },
  });
  expect(await findOutageApp(prisma, owner.accountId, outageId)).toBe(
    owner.appId,
  );
  const filters = { outageId, appId: owner.appId };
  const { deliveries } = await countTicked(prisma, owner.accountId, {
    filters,
  });
  const toOther = deliveries.filter(({ appId }) => appId === otherId);
  expect(toOther.reduce((sum, { count }) => sum + count, 0)).toBe(2);
  const question = await countResendable(prisma, owner.accountId, {
    filters,
    toAppId: otherId,
  });
  expect(question.apps).toMatchObject([{ app: { id: otherId }, count: 2 }]);
  expect(await resendCounted(prisma, queue, owner.accountId, question.id)).toBe(
    2,
  );
  await owner.finished();
  expect(other.requests).toHaveLength(5);
}, 30_000);

test("the Events page of an outage lists the events that waited in it and no others", async () => {
  const owner = await openPanel();
  owner.app.switch = "working";
  await runWorker(QUICK);
  await owner.post(payment("before@shop.in"));
  await owner.finished();
  owner.app.switch = "failing";
  await owner.post(payment("first@shop.in"));
  await owner.isFailing();
  for (const email of ["second@shop.in", "third@shop.in"])
    await owner.post(payment(email));
  const { id: outageId } = await owner.panel();
  const filters = { outageId, appId: owner.appId };
  const list = async (limit = 50) => {
    const { count, events } = await findEvents(
      prisma,
      owner.accountId,
      filters,
      limit,
    );
    return { count, customers: events.map(({ customer }) => customer) };
  };
  const times = (accountId = owner.accountId) =>
    findOutageTimes(prisma, accountId, outageId, "Asia/Kolkata");
  const { startedAt } = await owner.panel();
  expect(await times()).toBe(`${inIndia(startedAt)} to now`);
  const waited = ["third@shop.in", "second@shop.in", "first@shop.in"];
  expect(await list()).toEqual({ count: 3, customers: waited });

  owner.app.switch = "working";
  await owner.finished();
  await owner.isOver();
  const { recoveredAt } = await owner.panel();
  expect(await times()).toBe(
    `${inIndia(startedAt)} to ${inIndia(recoveredAt)}`,
  );
  expect(await times((await sendTo([])).accountId)).toBeNull();
  await owner.post(payment("after@shop.in"));
  await owner.finished();
  expect(await list()).toEqual({ count: 3, customers: waited });

  // A re-send does not take an event out of the outage it waited in.
  const [, , second] = await owner.events();
  const one = await countResendable(prisma, owner.accountId, {
    filters,
    eventIds: [second?.id ?? ""],
  });
  expect(one.apps).toMatchObject([{ count: 1 }]);
  await resendCounted(prisma, queue, owner.accountId, one.id);
  await owner.finished();
  expect(await list()).toEqual({ count: 3, customers: waited });
  expect(await list(2)).toEqual({ count: 3, customers: waited.slice(0, 2) });
  // "Select all" takes the one that was re-sent since as well, and each of them once.
  const all = await countResendable(prisma, owner.accountId, { filters });
  // The button counts the same, without the one that she unticked again.
  expect(
    await countTicked(prisma, owner.accountId, {
      filters,
      exceptIds: [second?.id ?? ""],
    }),
  ).toMatchObject({ ticked: 2, toAnyApp: 2 });
  const listed = await findEvents(prisma, owner.accountId, filters, 10);
  const { deliveryIds } = await prisma.resendQuestion.findUniqueOrThrow({
    where: { id: all.id },
  });
  expect(deliveryIds).toEqual(
    listed.events
      .flatMap(({ deliveries }) => deliveries.map(({ id }) => id))
      .toReversed(),
  );
  expect(
    await countEventsByState(prisma, owner.accountId, filters),
  ).toMatchObject({ delivered: 3, stuck: 0, waiting: 0 });
  const [before, first, , third] = await owner.events();
  const beside = (eventId = "") =>
    findNewerAndOlder(prisma, owner.accountId, filters, eventId);
  expect(await beside(second?.id)).toEqual({
    place: 2,
    newer: third?.id,
    older: first?.id,
  });
  expect(await beside(first?.id)).toMatchObject({ place: 3, older: null });
  expect(await beside(before?.id)).toMatchObject({ place: null });
}, 30_000);

test("while the owner has paused the app the events that still wait are not being sent again", async () => {
  const owner = await openPanel();
  await runWorker({ ...QUICK, secondsBetweenTries: [1, 1, 60, 60] });
  await owner.post(payment("good@shop.in"));
  await owner.isFailing();
  await owner.post(payment("bad@shop.in"));
  owner.app.answer = ({ body }) =>
    body.includes("bad") ? { status: 500, afterMs: 2_000 } : { status: 200 };
  const newest = async () => (await owner.panel()).events[0];
  await until(async () => (await newest())?.isSendingAgain === true);
  await owner.pause();
  expect(await newest()).toMatchObject({
    customer: "bad@shop.in",
    state: "waiting",
    isSendingAgain: false,
  });
  owner.app.answer = undefined;
  owner.app.switch = "working";
  await owner.resume();
  await owner.finished();
}, 30_000);

test("what the owner pressed during an outage is among its steps, in time order", async () => {
  const owner = await openPanel();
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 600,
  });
  await owner.post();
  await owner.isFailing();
  await owner.tryNow();
  await until(async () => (await owner.steps()).length === 4);
  await owner.pause();
  // Nothing is sent while she has it paused, whether it failed before or not.
  expect(await owner.panel()).toMatchObject({
    message: "",
    summary: `Failing since ${inIndia((await owner.panel()).startedAt)}. You paused it, so we don't try it until you press Resume.`,
  });
  await owner.resume();
  expect(await owner.panel()).toMatchObject({
    title: expect.stringMatching(/ to now$/) as string,
    summary: "Orders app was failing, and we are trying it again.",
  });
  // It is still broken, so we pause it again.
  await until(async () => (await owner.steps()).length === 7);
  owner.app.switch = "working";
  await owner.resume();
  await owner.finished();
  await owner.isOver();
  const { waitsFrom } = await prisma.outage.findFirstOrThrow({
    where: { appId: owner.appId },
  });
  expect((await owner.panel()).message).toBe(
    `No email was sent about it, because it ended before your 30 minutes were up. We counted them again from ${inIndia(waitsFrom)}.`,
  );
  // This press is after the outage.
  await owner.pause();
  await owner.resume();

  expect(await owner.steps()).toEqual([
    FIRST,
    PAUSED,
    "You pressed Try now.",
    FAILED,
    "You paused Orders app, and we stopped sending to it.",
    "You pressed Resume. The events we held started going out.",
    PAUSED,
    "You pressed Send all. The events we held started going out.",
    "The 1 waiting event was delivered.",
  ]);
  const times = (await owner.panel()).steps.map(({ at }) => at.getTime());
  expect(times).toEqual(times.toSorted((one, other) => one - other));
}, 30_000);

test("the panel says that she paused the app before it could answer", async () => {
  const owner = await openPanel();
  await runWorker(QUICK);
  await owner.post();
  await owner.isFailing();
  owner.app.answer = () => ({ status: 200, afterMs: 5_000 });
  await owner.resume();
  await owner.pause();
  expect((await owner.panel()).summary).toBe(
    "Orders app was failing. You paused it, so we send it nothing until you press Resume.",
  );
  owner.app.answer = undefined;
  owner.app.switch = "working";
  await owner.resume();
  await owner.finished();
  await owner.isOver();
}, 30_000);

test("the last step says that events were not sent because she turned their sender off", async () => {
  const owner = await openPanel();
  await runWorker({ ...QUICK, secondsBetweenChecks: 600 });
  await owner.post();
  await owner.isFailing();
  await owner.post();
  const { senderId } = await owner.routeTo(owner.app.url);
  await turnRouteOff(prisma, queue, owner.accountId, owner.appId, senderId);
  await owner.isOver();
  expect((await owner.steps()).at(-1)).toBe(
    "0 of 2 delivered. 2 were not sent, because you turned their sender off.",
  );
}, 30_000);

test("each time we stopped trying is a step", async () => {
  const owner = await openPanel();
  await runWorker({ ...QUICK, checkingStopsAfterSeconds: 2 });
  await owner.post();
  await owner.isFailing();
  const stops = async () =>
    (await owner.steps()).filter((text) =>
      /^Stripe → Orders app had failed for \d seconds, so we stopped trying\. Its events are saved\.$/.test(
        text,
      ),
    ).length;
  await until(async () => (await stops()) === 1);
  expect((await owner.panel()).summary).toBe(
    `Failing since ${inIndia((await owner.panel()).startedAt)}. We have stopped trying.`,
  );
  await owner.tryNow();
  await until(async () => (await stops()) === 2);
  owner.app.switch = "working";
  await owner.resume();
  await owner.finished();
  await owner.isOver();
  expect(await stops()).toBe(2);
}, 30_000);

const MINUTE = 60_000;
const refused = () => ({
  status: 429,
  body: {
    statusCode: 429,
    name: "daily_quota_exceeded",
    message: "You have exceeded your daily email sending quota.",
  },
});

test.each([
  {
    why: "it was emailed",
    says: "We emailed you at FAILING, and again at WORKING when it was working.",
  },
  {
    why: "the login has no real inbox",
    hasRealInbox: false,
    says: "No email was sent, because this login has no real inbox. The message from FAILING is in Messages.",
  },
  {
    why: "the limit was reached",
    emailsPerAccount: 0,
    says: "No email was sent, because the limit of 0 emails in 24 hours was reached. The message from FAILING is in Messages.",
  },
  {
    why: "Resend refused it",
    answer: refused,
    says: "The email could not be sent. The message from FAILING is in Messages.",
  },
  {
    why: "only the later one was emailed",
    emailsPerAccount: 0,
    emailsPerAccountLater: rules.emailsPerAccount,
    says: "We emailed you at WORKING when it was working.",
  },
])(
  "the panel says whether the owner was emailed: $why",
  async ({
    hasRealInbox = true,
    emailsPerAccount = rules.emailsPerAccount,
    emailsPerAccountLater = emailsPerAccount,
    answer,
    says,
  }) => {
    const owner = await openPanel();
    await prisma.account.update({
      where: { id: owner.accountId },
      data: { hasRealInbox },
    });
    await runWorker(QUICK);
    await owner.post();
    await owner.isFailing();
    const failingAt = Number((await owner.panel()).startedAt) + 31 * MINUTE;
    const workingAt = failingAt + 2 * MINUTE;
    const real = rules.emailsPerAccount;
    rules.emailsPerAccount = emailsPerAccount;
    resend.answer = answer;
    try {
      await lookForMessagesAt(failingAt);
      rules.emailsPerAccount = emailsPerAccountLater;
      owner.app.switch = "working";
      await owner.isOver();
      await lookForMessagesAt(workingAt);
      expect(await owner.messages()).toHaveLength(2);
      const { message } = await at(workingAt, owner.panel);
      expect(message.replaceAll("yesterday ", "")).toBe(
        says
          .replace("FAILING", inIndia(new Date(failingAt)))
          .replace("WORKING", inIndia(new Date(workingAt))),
      );
    } finally {
      rules.emailsPerAccount = real;
      resend.answer = undefined;
    }
  },
  30_000,
);

test("the panel says that no email was sent because the owner had paused the app when it was due", async () => {
  const owner = await openPanel();
  await runWorker(QUICK);
  await owner.post();
  await owner.isFailing();
  await owner.pause();
  const { secondsPerMinuteOfWait } = rules;
  // Her 30 minutes take 3 seconds here, and the pause lasts longer.
  rules.secondsPerMinuteOfWait = 0.1;
  try {
    const { pausedAt } = await prisma.outage.findFirstOrThrow({
      where: { appId: owner.appId },
    });
    await until(() => Date.now() > pausedAt.getTime() + 3_500);
    owner.app.switch = "working";
    await owner.resume();
    await owner.isOver();
    expect((await owner.panel()).message).toBe(
      "No email was sent about it, because you had paused Orders app.",
    );
  } finally {
    rules.secondsPerMinuteOfWait = secondsPerMinuteOfWait;
  }
}, 30_000);
