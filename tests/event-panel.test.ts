import { setTimeout as sleep } from "node:timers/promises";
import type { SenderKind } from "database/client";
import { findApp } from "database/app";
import { renameSender } from "database/account";
import {
  pauseApp,
  resumeApp,
  turnRouteOff,
  turnRouteOn,
  updateApp,
} from "database/controls";
import { findEventPanel } from "database/event-panel";
import { openQueue } from "database/open-queue";
import { resendDeliveries } from "database/resend";
import { afterAll, expect, test } from "vitest";
import { apps, pool, prisma, runWorker, sendTo, until } from "./event-path.ts";

const boss = openQueue(pool, "pgboss");
afterAll(() => boss.stop());

/** An account whose sender "Stripe" goes to "Orders app". */
async function setUp(kind: SenderKind = "stripe") {
  const app = apps.add();
  const account = await sendTo([app.url], kind);
  const { accountId } = account;
  const panels = async () =>
    Promise.all(
      (await account.events()).map(async ({ id }) => {
        const panel = await findEventPanel(
          prisma,
          accountId,
          id,
          "Asia/Kolkata",
        );
        const [delivery] = panel?.deliveries ?? [];
        if (!panel || !delivery) throw new Error("There is no panel");
        return { panel, delivery };
      }),
    );
  /** The panel of the only event. */
  const onlyPanel = async () => {
    const [first] = await panels();
    if (!first) throw new Error("There is no event");
    return first;
  };
  /** The lines of the only delivery of the only event, without the milliseconds, which are never the same. */
  const lines = async () =>
    (await onlyPanel()).delivery.history.map(({ words, ms }) =>
      ms === null ? words : `${words} in N ms`,
    );
  const { id: appId } = await prisma.app.findFirstOrThrow({
    where: { accountId },
  });
  const { senderId } = await account.routeTo(app.url);
  await renameSender(prisma, accountId, senderId, "Stripe");
  const press = [prisma, boss, accountId, appId] as const;
  return {
    ...account,
    app,
    panels,
    onlyPanel,
    lines,
    page: () => findApp(prisma, accountId, appId),
    pause: () => pauseApp(...press),
    resume: () => resumeApp(...press),
    untick: () => turnRouteOff(...press, senderId),
    tick: () => turnRouteOn(prisma, boss, accountId, appId, senderId),
  };
}

const timeInIndia = (at: Date | null | undefined) =>
  new Date((at?.getTime() ?? 0) + 5.5 * 60 * 60 * 1000)
    .toISOString()
    .slice(11, 16);

test("the panel tells every try and re-send of an event in words", async () => {
  const { accountId, app, post, finished, onlyPanel, onlyDelivery, lines } =
    await setUp();
  const answers = [
    { status: 500, afterMs: 300, body: "TypeError in refunds.js" },
    { status: 200, afterMs: 5_000 },
    { status: 599 },
    { status: 200, body: "OK" },
    { status: 202, body: "Got it again" },
  ];
  app.answer = () => answers[app.requests.length - 1];
  await runWorker({
    secondsBetweenTries: [0, 0, 0, 0],
    failuresInARowBeforePause: 100,
    replyWaitSeconds: 1,
  });
  await post();
  await finished();
  expect(await lines()).toEqual([
    "First try: failed, 500 Internal Server Error in N ms",
    "Second try: failed, no answer within 1 seconds",
    "Third try: failed, 599 in N ms",
    "Fourth try: 200 OK in N ms",
  ]);
  const [first, second] = (await onlyPanel()).delivery.history;
  expect(first?.replyText).toBe("TypeError in refunds.js");
  expect(second?.replyText).toBeNull();
  expect(first?.ms).toBeGreaterThanOrEqual(290);
  expect(first?.ms).toBeLessThan(1_000);

  const { id } = (await onlyDelivery()).delivery;
  await resendDeliveries(prisma, boss, accountId, [id]);
  await finished();
  const { delivery } = await onlyDelivery();
  expect((await lines()).slice(4)).toEqual([
    `Re-sent by you at ${timeInIndia(delivery.resentAt[0])}`,
    "First try: 202 Accepted in N ms",
  ]);
  const { history } = (await onlyPanel()).delivery;
  expect(history.map(({ isResult }) => isResult)).toEqual([
    ...[true, true, true, true],
    ...[false, true],
  ]);
  expect((await onlyPanel()).delivery).toMatchObject({
    app: { name: "Orders app" },
    route: "Stripe → Orders app",
    isRouteOn: true,
    state: "delivered",
    isSendingAgain: false,
  });
});

test("a check shows as a try of the event that was used", async () => {
  const { app, post, finished, lines, routeTo } = await setUp();
  app.switch = "failing";
  await runWorker({
    secondsBetweenTries: [0, 0, 0, 0],
    secondsBetweenChecks: 1,
  });
  await post();
  await until(async () => (await routeTo(app.url)).state === "paused");
  await until(() => app.requests.length === 5);
  app.switch = "working";
  await finished();
  const failed = "failed, 500 Internal Server Error in N ms";
  expect(await lines()).toEqual([
    `First try: ${failed}`,
    `Second try: ${failed}`,
    `Third try: ${failed}`,
    "Held. We paused Stripe → Orders app after 3 failed tries in a row.",
    `Fourth try: ${failed}`,
    `Fifth try: ${failed}`,
    "6th try: 200 OK in N ms",
  ]);
});

test("an event that arrives during a pause says so, and one that is stuck says that we stopped", async () => {
  const { app, post, finished, panels, routeTo, pause, resume } = await setUp();
  const lines = async () =>
    (await panels()).map(({ delivery }) =>
      delivery.history.map(({ words }) => words),
    );
  app.switch = "failing";
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
  });
  await post("before");
  await until(async () => (await routeTo(app.url)).state === "paused");
  await post("during");
  app.answer = ({ body }) => ({
    status: body.toString() === "during" ? 200 : 500,
  });
  await until(async () => (await routeTo(app.url)).state === "sending");
  // A success between its failures keeps the route from being paused again.
  while ((await panels())[0]?.delivery.state === "waiting") {
    await post("during");
    await sleep(200);
  }
  await finished();
  const [before, during] = await lines();
  expect(before).toContain(
    "Held. We paused Stripe → Orders app after 3 failed tries in a row.",
  );
  // The 3 tries before the pause and the checks do not count: it got a fresh 5 after them.
  const failures = before?.filter((words) => words.includes("failed, 500"));
  expect(failures?.length).toBeGreaterThanOrEqual(8);
  expect(before?.slice(-6)).toEqual([
    ...["First", "Second", "Third", "Fourth", "Fifth"].map(
      (name) => `${name} try: failed, 500 Internal Server Error`,
    ),
    "Stuck. It failed 5 times, so we stopped trying.",
  ]);
  expect(during?.[0]).toBe(
    "Arrived while Stripe → Orders app was paused. Held.",
  );
  expect(during?.at(-1)).toContain("200 OK");

  await pause();
  await post("during");
  expect((await lines()).at(-1)).toEqual([
    "Arrived while you had Orders app paused. Held.",
  ]);
  await resume();
  await finished();
  expect((await lines()).at(-1)).toEqual([
    "Arrived while you had Orders app paused. Held.",
    "Sent after you pressed Resume: 200 OK",
  ]);
}, 40_000);

test("an event that was on its way when its sender was paused, and got through, was not held", async () => {
  const { app, post, panels, finished, routeTo } = await setUp();
  app.answer = ({ body }) =>
    body.toString() === "slow"
      ? { status: 200, afterMs: 3_000 }
      : { status: app.requests.length > 4 ? 200 : 500 };
  await runWorker({
    secondsBetweenTries: [0, 0, 0, 0],
    secondsBetweenChecks: 4,
  });
  await post("slow");
  await until(() => app.open === 1);
  await post("bad");
  await until(async () => (await routeTo(app.url)).state === "paused");
  expect(app.open).toBe(1);
  await finished(20_000);
  const [slow] = await panels();
  expect(slow?.delivery.history.map(({ words }) => words)).toEqual([
    "First try: 200 OK",
  ]);
}, 30_000);

test("a try that is open and a try lost to a restart are told as they are", async () => {
  const { app, post, finished, lines } = await setUp();
  app.answer = () => ({ status: 200, afterMs: 60_000 });
  const running = await runWorker();
  await post();
  expect(await lines()).toEqual([]);
  await until(() => app.requests.length === 1);
  expect(await lines()).toEqual(["First try: waiting for an answer"]);
  await running.kill();
  app.answer = undefined;
  await runWorker();
  await finished(35_000);
  expect(await lines()).toEqual([
    "No reply recorded. Our worker restarted. Sent again.",
    "Second try: 200 OK in N ms",
  ]);
}, 60_000);

test("one that is stuck after a try was lost to a restart says that no reply of it is recorded", async () => {
  const { app, post, finished, lines } = await setUp();
  app.answer = () =>
    app.requests.length < 5
      ? { status: 500 }
      : { status: 200, afterMs: 60_000 };
  const quick = {
    secondsBetweenTries: [0, 0, 0, 0],
    failuresInARowBeforePause: 100,
  };
  const running = await runWorker(quick);
  await post();
  await until(() => app.requests.length === 5);
  await running.kill();
  await runWorker(quick);
  await finished(35_000);
  expect((await lines()).slice(-2)).toEqual([
    "No reply recorded. Our worker restarted.",
    "Stuck. 4 of its 5 tries failed and 1 has no reply recorded, so we stopped trying.",
  ]);
}, 60_000);

test("what was held says whether it was sent when the app answered again or after the owner pressed Send all", async () => {
  const { app, post, panels, finished, routeTo, resume } = await setUp();
  const lastLines = async () =>
    (await panels()).map(({ delivery }) => delivery.history.at(-1)?.words);
  const isPaused = async () => (await routeTo(app.url)).state === "paused";
  app.switch = "failing";
  const checking = await runWorker({
    secondsBetweenTries: [0, 0, 0, 0],
    secondsBetweenChecks: 2,
  });
  await post("1");
  await until(isPaused);
  for (const body of ["2", "3"]) await post(body);
  app.switch = "working";
  await finished();
  const last = await lastLines();
  const again = "Sent when the app answered again: 200 OK";
  expect(last.filter((words) => words === again)).toHaveLength(2);
  // The third one was the check that the app answered.
  expect(last.find((words) => words !== again)).toMatch(/ try: 200 OK$/);

  await checking.stop();
  app.switch = "failing";
  await runWorker({ secondsBetweenTries: [0, 0, 0, 0] });
  await post("4");
  await until(isPaused);
  app.switch = "working";
  await resume();
  await finished();
  expect((await lastLines()).at(-1)).toBe(
    "Sent after you pressed Send all: 200 OK",
  );
}, 30_000);

test("a check that is answered after the owner pressed Pause does not count as what sent the held events", async () => {
  const { app, post, panels, finished, routeTo, pause, resume } = await setUp();
  const deliveries = async () =>
    (await panels()).map(({ delivery }) => delivery);
  app.switch = "failing";
  await runWorker({
    secondsBetweenTries: [0, 0, 0, 0],
    secondsBetweenChecks: 1,
  });
  await post();
  await until(async () => (await routeTo(app.url)).state === "paused");
  await post();
  let isChecked = false;
  app.answer = () => {
    isChecked = true;
    return { status: 200, afterMs: 3_000 };
  };
  await until(() => isChecked);
  await pause();
  await until(async () =>
    (await deliveries()).some(({ state }) => state === "delivered"),
  );
  expect((await routeTo(app.url)).state).toBe("paused");
  app.answer = undefined;
  app.switch = "working";
  await resume();
  await finished();
  const last = (await deliveries()).map(
    ({ history }) => history.at(-1)?.words ?? "",
  );
  // The other one is the check itself.
  expect(last.filter((words) => !words.includes(" try: 200 OK"))).toEqual([
    "Sent after you pressed Resume: 200 OK",
  ]);
}, 30_000);

test("after a pause, a try that follows one lost to a restart is the second one", async () => {
  const { app, post, finished, lines, pause, resume } = await setUp();
  const running = await runWorker();
  await pause();
  await post();
  app.answer = () => ({ status: 200, afterMs: 60_000 });
  await resume();
  await until(() => app.requests.length === 1);
  await running.kill();
  app.answer = undefined;
  await runWorker();
  await finished(35_000);
  expect(await lines()).toEqual([
    "Arrived while you had Orders app paused. Held.",
    "No reply recorded. Our worker restarted. Sent again.",
    "Second try: 200 OK in N ms",
  ]);
}, 60_000);

test("an event that is re-sent while its app is paused says why nothing follows", async () => {
  const { accountId, post, finished, onlyPanel, pause, resume } = await setUp();
  const words = async () =>
    (await onlyPanel()).delivery.history.slice(1).map(({ words }) => words);
  await runWorker();
  await post();
  await finished();
  await pause();
  const { id } = (await onlyPanel()).delivery;
  await resendDeliveries(prisma, boss, accountId, [id]);
  expect(await words()).toEqual([
    expect.stringMatching(
      /^Re-sent by you at \d\d:\d\d\. Held, because Orders app is not being sent to right now\.$/,
    ),
  ]);
  await resume();
  await finished();
  expect(await words()).toEqual([
    expect.stringMatching(
      /^Re-sent by you at \d\d:\d\d\. Held, because Orders app was not being sent to at that time\.$/,
    ),
    "Sent after you pressed Resume: 200 OK",
  ]);
});

test("an empty reply and one that could not be read are told apart", async () => {
  const { app, post, panels, finished } = await setUp();
  app.answer = ({ body }) =>
    body.toString() === "empty"
      ? { status: 200 }
      : {
          status: 200,
          headers: { "Content-Encoding": "gzip" },
          body: "not compressed at all",
        };
  await runWorker();
  await post("empty");
  await post("not readable");
  await finished();
  expect(
    (await panels()).map(({ delivery }) => delivery.history.at(-1)),
  ).toMatchObject([
    {
      words: "First try: 200 OK",
      replyText: null,
      aboutReply: "What the app sent back: nothing. Its reply was empty.",
    },
    {
      words: "First try: 200 OK",
      replyText: null,
      aboutReply: "What the app sent back could not be read.",
    },
  ]);
});

test.each<{
  kind: SenderKind;
  topic?: string;
  body: object;
  orderNumber: string | null;
}>([
  {
    kind: "shopify",
    topic: "orders/create",
    body: { name: "#1042" },
    orderNumber: "#1042",
  },
  {
    kind: "shopify",
    topic: "shop/update",
    body: { name: "Riya's shop" },
    orderNumber: null,
  },
  {
    kind: "stripe",
    body: {
      type: "payment_intent.succeeded",
      data: { object: { metadata: { order_id: "1042" } } },
    },
    orderNumber: "#1042",
  },
  {
    kind: "stripe",
    body: { type: "payment_intent.succeeded", data: { object: {} } },
    orderNumber: null,
  },
])(
  "the panel of a $kind event with $body names the order $orderNumber",
  async ({ kind, topic, body, orderNumber }) => {
    const { post, onlyPanel } = await setUp(kind);
    await post(
      JSON.stringify(body),
      topic ? { "X-Shopify-Topic": topic } : undefined,
    );
    expect((await onlyPanel()).panel.orderNumber).toBe(orderNumber);
  },
);

test("a Not sent delivery says when its route was turned off", async () => {
  const { post, lines, onlyPanel, onlyDelivery, untick } = await setUp();
  await post();
  await untick();
  const { finishedAt } = (await onlyDelivery()).delivery;
  expect(finishedAt).not.toBeNull();
  expect(await lines()).toEqual([
    `Not sent. You turned off Stripe → Orders app at ${timeInIndia(finishedAt)}.`,
  ]);
  expect((await onlyPanel()).delivery).toMatchObject({
    state: "not_sent",
    isRouteOn: false,
  });
});

test("a Not sent delivery that is re-sent keeps the line that says so, before the re-send", async () => {
  const { accountId, post, finished, lines, onlyDelivery, untick, tick } =
    await setUp();
  const press = async () => {
    await tick();
    const { id } = (await onlyDelivery()).delivery;
    expect(await resendDeliveries(prisma, boss, accountId, [id])).toBe(1);
  };
  const turnOff = async () => {
    await untick();
    const { finishedAt } = (await onlyDelivery()).delivery;
    return `Not sent. You turned off Stripe → Orders app at ${timeInIndia(finishedAt)}.`;
  };
  await post();
  const first = await turnOff();
  await press();
  const second = await turnOff();
  await press();
  await runWorker();
  await finished();
  const { resentAt } = (await onlyDelivery()).delivery;
  expect(await lines()).toEqual([
    first,
    `Re-sent by you at ${timeInIndia(resentAt[0])}`,
    second,
    `Re-sent by you at ${timeInIndia(resentAt[1])}`,
    "First try: 200 OK in N ms",
  ]);
});

test("the panel tells for each app of an event how it went there", async () => {
  const [orders, inventory] = [apps.add(), apps.add()];
  orders.answer = () => ({ status: 200, body: "Saved" });
  inventory.answer = () => ({ status: 500, body: "Out of memory" });
  const { accountId, post, finished, events, routeTo } = await sendTo([
    orders.url,
    inventory.url,
  ]);
  const { appId } = await routeTo(inventory.url);
  await updateApp(prisma, accountId, appId, { name: "Inventory app" });
  await runWorker({
    secondsBetweenTries: [0, 0, 0, 0],
    failuresInARowBeforePause: 100,
  });
  await post();
  await finished();
  const [event] = await events();
  const open = async () =>
    (await findEventPanel(prisma, accountId, event?.id ?? "", "Asia/Kolkata"))
      ?.deliveries ?? [];
  const failed = { words: expect.stringContaining("failed, 500") as string };
  const delivered = {
    route: "Stripe → Orders app",
    state: "delivered",
    history: [{ words: "First try: 200 OK", replyText: "Saved" }],
  };
  expect(await open()).toMatchObject([
    delivered,
    {
      route: "Stripe → Inventory app",
      state: "stuck",
      history: [
        ...Array<object>(5).fill({ ...failed, replyText: "Out of memory" }),
        { words: "Stuck. It failed 5 times, so we stopped trying." },
      ],
    },
  ]);

  inventory.answer = undefined;
  const [, stuck] = await open();
  await resendDeliveries(prisma, boss, accountId, [stuck?.id ?? ""]);
  await finished();
  expect(await open()).toMatchObject([
    delivered,
    {
      state: "delivered",
      history: [
        ...Array<object>(5).fill(failed),
        { words: "Stuck. It failed 5 times, so we stopped trying." },
        { words: expect.stringMatching(/^Re-sent by you at/) as string },
        { words: "First try: 200 OK" },
      ],
    },
  ]);
  expect(orders.requests).toHaveLength(1);
});

test("an event held by the owner's pause is being sent again after Resume, until its app has answered", async () => {
  const { app, post, panels, finished, pause, resume } = await setUp();
  const sendingAgain = async () =>
    (await panels()).map(({ delivery }) => delivery.isSendingAgain);
  app.answer = () => ({ status: 200, afterMs: 1_000 });
  await runWorker({ openTriesPerApp: 1 });
  await pause();
  for (const body of ["1", "2"]) await post(body);
  expect(await sendingAgain()).toEqual([false, false]);
  await resume();
  expect(await sendingAgain()).toEqual([true, true]);
  await pause();
  expect(await sendingAgain()).toEqual([false, false]);
  await resume();
  await post("new");
  await until(async () => (await panels())[0]?.delivery.state === "delivered");
  expect(await sendingAgain()).toEqual([false, true, false]);
  await finished();
  expect(await sendingAgain()).toEqual([false, false, false]);
});

test("an event that was on its way while its sender was unticked and ticked again is not being sent again", async () => {
  const { app, post, onlyPanel, page, untick, tick, finished } = await setUp();
  app.answer = () => ({ status: 200, afterMs: 2_000 });
  await runWorker();
  await post();
  await until(() => app.open === 1);
  await untick();
  await tick();
  expect((await onlyPanel()).delivery).toMatchObject({
    state: "waiting",
    isSendingAgain: false,
  });
  expect((await page())?.routes).toMatchObject([{ isSendingAgain: false }]);
  await finished();
});

test("an old event that is re-sent later does not count as being sent again after the pause", async () => {
  const { app, accountId, post, panels, page, finished, pause, resume } =
    await setUp();
  const first = await runWorker();
  await post("old");
  await finished();
  await pause();
  await post("held");
  await resume();
  await finished();
  await first.stop();
  expect(app.requests).toHaveLength(2);
  const [old] = await panels();
  await resendDeliveries(prisma, boss, accountId, [old?.delivery.id ?? ""]);
  expect((await panels())[0]?.delivery).toMatchObject({
    state: "waiting",
    isSendingAgain: false,
  });
  expect((await page())?.routes).toMatchObject([{ isSendingAgain: false }]);
  await runWorker();
  await finished();
});

test("an event that was held is being sent again once the pause is over, until its app has answered", async () => {
  const { app, post, panels, finished, routeTo } = await setUp();
  const sendingAgain = async () =>
    (await panels()).map(({ delivery }) => delivery.isSendingAgain);
  app.switch = "failing";
  await runWorker({
    secondsBetweenTries: [600, 600, 600, 600],
    secondsBetweenChecks: 2,
    openTriesPerApp: 1,
    failuresInARowBeforePause: 2,
  });
  for (const body of ["1", "1"]) await post(body);
  await until(async () => (await routeTo(app.url)).state === "paused");
  for (const body of ["2", "3"]) await post(body);
  expect(await sendingAgain()).toEqual([false, false, false, false]);

  // The first event is the check and the second goes out after it. Event 2 stays open, then fails once.
  let isAnswered = false;
  app.answer = ({ body }) => {
    if (body.toString() !== "2") return { status: 200 };
    return isAnswered ? { status: 200 } : { status: 500, afterMs: 2_000 };
  };
  await until(async () => (await routeTo(app.url)).state === "sending");
  await post("new");
  await until(
    async () =>
      app.requests.at(-1)?.body.toString() === "2" &&
      (await panels())[1]?.delivery.state === "delivered",
  );
  expect(await sendingAgain()).toEqual([false, false, true, true, false]);
  isAnswered = true;
  await until(async () => (await panels())[3]?.delivery.state === "delivered");
  const [, , failedOnce] = await panels();
  expect(failedOnce?.delivery).toMatchObject({
    state: "waiting",
    isSendingAgain: false,
  });
  await pool.query(
    `update pgboss.job set start_after = now() where state = 'created'`,
  );
  await finished();
}, 30_000);

test.each([
  {
    body: '{"id":12345678901234567890,"total":1.00,"note":"a: {b}, \\"c\\"","empty":[{},[]],"items":[1,true,null]}',
    payload: `{
  "id": 12345678901234567890,
  "total": 1.00,
  "note": "a: {b}, \\"c\\"",
  "empty": [
    {},
    []
  ],
  "items": [
    1,
    true,
    null
  ]
}`,
  },
  { body: '{\r\n\t"a" : [ ]\r\n}', payload: '{\n  "a": []\n}' },
  { body: "name=Asha&total=1", payload: "name=Asha&total=1" },
  { body: '{"cut off": ', payload: '{"cut off": ' },
  { body: "", payload: "" },
  { body: new Uint8Array([0x89, 0x50, 0xff, 0x00]), payload: null },
])("the payload of $body is laid out to be read", async ({ body, payload }) => {
  const { post, onlyPanel } = await setUp();
  await post(body);
  expect((await onlyPanel()).panel).toMatchObject({
    payload,
    isTooLongLaidOut: false,
  });
});

test("a payload that is nested very deep is shown as it arrived", async () => {
  const { post, onlyPanel } = await setUp();
  // Laid out, it would be 200 million characters long.
  const body = "[".repeat(10_000) + "]".repeat(10_000);
  await post(body);
  const { payload, isTooLongLaidOut } = (await onlyPanel()).panel;
  expect(payload?.length).toBe(body.length);
  expect(isTooLongLaidOut).toBe(true);
});

test("a long payload without deep nesting is shown as it arrived when its lines would make it too long", async () => {
  const { post, panels } = await setUp();
  const list = `[${"0,".repeat(200_000)}0]`;
  const inside = `{"data":{"object":{"counts":${list}}}}`;
  await post(inside);
  await post(list);
  const [first, second] = await panels();
  expect(first?.panel.payload === inside).toBe(true);
  expect(first?.panel.isTooLongLaidOut).toBe(true);
  // With fewer spaces before each line it is not too long.
  expect(second?.panel.isTooLongLaidOut).toBe(false);
});

test("the panel shows the event and its headers as they arrived, and only to its own account", async () => {
  const { accountId, post, onlyPanel, events } = await setUp();
  const other = await setUp();
  const addedByOurHosts = {
    "X-Forwarded-For": "203.0.113.7",
    "X-Forwarded-Host": "in.trycatchup.cloud",
    "X-Forwarded-Proto": "https",
    "X-Real-Ip": "203.0.113.7",
  };
  await post(
    JSON.stringify({
      id: "evt_1",
      type: "payment_intent.succeeded",
      data: { object: { amount_received: 120000, currency: "inr" } },
    }),
    { "Stripe-Signature": "t=1,v1=abc", ...addedByOurHosts },
  );
  const { panel } = await onlyPanel();
  expect(panel).toMatchObject({
    title: "Payment of ₹1,200 succeeded",
    type: "payment_intent.succeeded",
    senderEventId: "evt_1",
    customer: "no email in this event",
    receivedAt: expect.any(Date) as Date,
    sender: { kind: "stripe", name: "Stripe" },
  });
  expect(panel.headers).toContainEqual({
    name: "stripe-signature",
    value: "t=1,v1=abc",
  });
  const names = panel.headers.map(({ name }) => name);
  for (const added of Object.keys(addedByOurHosts))
    expect(names).not.toContain(added.toLowerCase());
  const [event] = await events();
  const open = (account: string) =>
    findEventPanel(prisma, account, event?.id ?? "", "Asia/Kolkata");
  expect(await open(other.accountId)).toBeNull();
  expect(await open(accountId)).not.toBeNull();
});
