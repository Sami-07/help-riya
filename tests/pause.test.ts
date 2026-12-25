import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import {
  apps,
  CLOCK_SLACK_MS,
  databaseUrl,
  openJobs,
  pool,
  runWorker,
  sendTo,
  until,
} from "./event-path.ts";
import { openGate } from "./gate.ts";

const bodies = (requests: { body: Buffer }[]) =>
  requests.map(({ body }) => body.toString());

test("three failed tries in a row pause the route, and nothing more goes to the app", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, events, routeTo } = await sendTo([app.url]);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 600,
  });
  await post("first");
  await until(async () => (await routeTo(app.url)).state === "paused");
  for (const body of ["second", "third"]) await post(body);
  await sleep(2_000);

  expect(bodies(app.requests)).toEqual(["first", "first", "first"]);
  expect(await routeTo(app.url)).toMatchObject({
    state: "paused",
    pausedAt: expect.any(Date) as Date,
    pauseNumber: 1,
    failuresInARow: 3,
    checkingStoppedAt: null,
    held: 3,
    lastReply: {
      outcome: "failure",
      replyCode: 500,
      replyText: "Something broke",
    },
  });
  for (const { deliveries } of await events())
    expect(deliveries[0]?.state).toBe("waiting");
});

test("the checks of a paused route go round the held deliveries and use up none of their 5 tries", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, events, routeTo } = await sendTo([app.url]);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
  });
  await post("1");
  await until(async () => (await routeTo(app.url)).state === "paused");
  for (const body of ["2", "3"]) await post(body);
  await until(() => app.requests.length >= 3 + 5);

  expect(bodies(app.requests).slice(0, 8)).toEqual([
    "1",
    "1",
    "1",
    "1",
    "2",
    "3",
    "1",
    "2",
  ]);
  const gaps = app.requests
    .slice(4, 8)
    .map(({ at }, index) => at - (app.requests[index + 3]?.at ?? 0));
  for (const gap of gaps) {
    expect(gap).toBeGreaterThan(1_000 - CLOCK_SLACK_MS);
    expect(gap).toBeLessThan(2_000);
  }
  const deliveries = (await events()).map(({ deliveries: [one] }) => one);
  expect(deliveries.map((one) => one?.triesLeft)).toEqual([2, 5, 5]);
  for (const delivery of deliveries.slice(1))
    for (const { kind, pauseNumber } of delivery?.tries ?? [])
      expect([kind, pauseNumber]).toEqual(["check", 1]);
  expect(deliveries[0]?.tries.slice(0, 4).map(({ kind }) => kind)).toEqual([
    "normal",
    "normal",
    "normal",
    "check",
  ]);
});

test("the checks come less often after a while, and then stop with no job left", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, routeTo } = await sendTo([app.url]);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
    laterChecksAfterSeconds: 2.5,
    secondsBetweenLaterChecks: 4,
    checkingStopsAfterSeconds: 9,
  });
  await post();
  await until(
    async () => (await routeTo(app.url)).checkingStoppedAt !== null,
    22_000,
  );
  const pausedAt = (await routeTo(app.url)).pausedAt?.getTime() ?? 0;
  const checks = app.requests.slice(3).map(({ at }) => at - pausedAt);
  const waits = checks.map((at, index) => at - (checks[index - 1] ?? 0));
  const often = waits.filter((wait) => wait < 2_500);
  const later = waits.slice(often.length);
  expect(often.length).toBeGreaterThanOrEqual(2);
  expect(Math.min(...often)).toBeGreaterThan(1_000 - CLOCK_SLACK_MS);
  expect(later.length).toBeGreaterThanOrEqual(1);
  expect(Math.min(...later)).toBeGreaterThan(4_000 - CLOCK_SLACK_MS);
  expect(checks.at(-1)).toBeLessThan(9_000 + CLOCK_SLACK_MS);

  await post();
  await until(async () => (await openJobs()).length === 0);
  expect(app.requests).toHaveLength(3 + checks.length);
  expect(await routeTo(app.url)).toMatchObject({ state: "paused", held: 2 });
}, 30_000);

test("an accepted check brings the route back, and every held event goes out oldest first with a fresh 5 tries", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, events, finished, routeTo } = await sendTo([app.url]);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
    // Side by side, requests would reach the app in any order.
    openTriesPerApp: 1,
  });
  await post("1");
  await until(async () => (await routeTo(app.url)).state === "paused");
  for (const body of ["2", "3", "4", "5", "6", "7", "8"]) await post(body);
  // The three tries that paused the route and one check, with event 1.
  await until(() => app.requests.length === 4);
  app.answer = () => ({ status: 200, afterMs: 200 });
  await until(() => app.requests.length === 7);
  await post("new");
  await finished();

  expect(bodies(app.requests.slice(4))).toEqual([
    "2",
    "1",
    "3",
    "4",
    "5",
    "6",
    "7",
    "8",
    "new",
  ]);
  expect(await routeTo(app.url)).toMatchObject({
    state: "sending",
    failuresInARow: 0,
    pausedAt: null,
    pauseNumber: 1,
    held: 0,
    lastReply: { outcome: "success" },
  });
  const deliveries = (await events()).map(({ deliveries: [one] }) => one);
  // The check of event 2 used up no try, and every other one was delivered with the first of its 5.
  expect(deliveries.map((one) => one?.triesLeft)).toEqual([
    4, 5, 4, 4, 4, 4, 4, 4, 4,
  ]);
  expect(await openJobs()).toEqual([]);
});

test("a catch-up that needs longer than one save may take still gets everything out, oldest first", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, finished, routeTo } = await sendTo([app.url]);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
    openTriesPerApp: 1,
    deliveriesPerCatchUpStep: 50,
  });
  await post("0");
  await until(async () => (await routeTo(app.url)).state === "paused");
  for (let sent = 0; sent < 120; sent += 1) await post(String(sent + 1));
  await until(async () => (await openJobs()).length === 1);
  // 121 jobs take 6 seconds, and a save is cut off after 5.
  await pool.query(`
    create function slow() returns trigger language plpgsql as $$ begin perform pg_sleep(0.05); return new; end $$;
    create trigger slow before insert on pgboss.job for each row execute function slow()`);
  try {
    app.switch = "working";
    const before = app.requests.length;
    await finished(40_000);

    // The first is the check, with whichever delivery was next.
    const sent = bodies(app.requests.slice(before)).map(Number);
    expect(sent.slice(1)).toEqual(
      sent.slice(1).toSorted((one, other) => one - other),
    );
    expect(sent).toHaveLength(121);
  } finally {
    await pool.query("drop function slow cascade");
  }
}, 60_000);

test("replies that come after the pause are saved on their tries and change nothing about the route", async () => {
  const app = apps.add();
  app.answer = ({ body }) => {
    if (body.toString() === "late success")
      return { status: 200, afterMs: 2_000 };
    if (body.toString() === "late failure")
      return { status: 500, afterMs: 2_000 };
    return { status: 500 };
  };
  const { post, events, routeTo } = await sendTo([app.url]);
  await runWorker({ secondsBetweenChecks: 600, openTriesPerApp: 5 });
  for (const body of ["late success", "late failure"]) await post(body);
  await until(() => app.open === 2);
  for (const body of ["1", "2", "3"]) await post(body);
  await until(async () => (await routeTo(app.url)).state === "paused");
  expect(app.open).toBe(2);
  const atThePause = await routeTo(app.url);
  await until(async () =>
    (await events())
      .slice(0, 2)
      .every(({ deliveries }) => deliveries[0]?.tries[0]?.outcome),
  );

  const [success, failure] = (await events()).map(
    ({ deliveries: [one] }) => one,
  );
  expect(success).toMatchObject({
    state: "delivered",
    tries: [{ outcome: "success", pauseNumber: 0 }],
  });
  expect(failure).toMatchObject({
    state: "waiting",
    tries: [{ outcome: "failure", replyCode: 500, pauseNumber: 0 }],
  });
  const { lastReply, ...route } = await routeTo(app.url);
  expect(route).toMatchObject({ state: "paused", failuresInARow: 3, held: 4 });
  // One of the 5 that were held is Delivered by now.
  expect(atThePause).toMatchObject({ ...route, held: 5 });
  expect(lastReply?.finishedAt).toEqual(
    [success, failure]
      .map((one) => one?.tries[0]?.finishedAt)
      .toSorted((one, other) => Number(other) - Number(one))[0],
  );
});

test("a late failure on a route that is sending again gives its event a fresh 5 tries", async () => {
  const app = apps.add();
  app.answer = ({ body }) =>
    body.toString() === "late" && app.requests.length === 1
      ? { status: 500, afterMs: 4_000 }
      : { status: 500 };
  const { post, onlyDelivery, events, finished, routeTo } = await sendTo([
    app.url,
  ]);
  await runWorker({
    secondsBetweenTries: [600, 600, 600, 600],
    secondsBetweenChecks: 1,
    openTriesPerApp: 5,
  });
  await post("late");
  await until(() => app.open === 1);
  const { delivery } = await onlyDelivery();
  for (const body of ["1", "2", "3"]) await post(body);
  await until(async () => (await routeTo(app.url)).state === "paused");
  app.answer = undefined;
  await until(async () => (await routeTo(app.url)).state === "sending");
  expect(app.open).toBe(1);
  await finished();

  const [late] = (await events()).map(({ deliveries: [one] }) => one);
  expect(late).toMatchObject({
    id: delivery.id,
    state: "delivered",
    triesLeft: 4,
    tries: [{ outcome: "failure" }, { outcome: "success" }],
  });
  expect(await routeTo(app.url)).toMatchObject({
    state: "sending",
    failuresInARow: 0,
    pauseNumber: 1,
  });
});

test("failing again during the catch-up pauses the route again, and its checks bring everything out", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, events, finished, routeTo } = await sendTo([app.url]);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
    openTriesPerApp: 1,
  });
  await post("1");
  await until(async () => (await routeTo(app.url)).state === "paused");
  for (let number = 2; number <= 10; number += 1) await post(String(number));
  app.switch = "working";
  let answered = 0;
  app.answer = () => ({ status: (answered += 1) <= 4 ? 200 : 500 });
  await until(async () => (await routeTo(app.url)).pauseNumber === 2);
  expect(await routeTo(app.url)).toMatchObject({
    state: "paused",
    failuresInARow: 3,
    held: 6,
  });
  await until(() => answered > 4 + 3);
  app.answer = undefined;
  await finished();

  const deliveries = (await events()).map(({ deliveries: [one] }) => one);
  expect(deliveries.map((one) => one?.state)).toEqual(
    Array(10).fill("delivered"),
  );
  const pausesWithChecks = deliveries.flatMap((one) =>
    one?.tries.flatMap(({ kind, pauseNumber }) =>
      kind === "check" ? pauseNumber : [],
    ),
  );
  expect(new Set(pausesWithChecks)).toEqual(new Set([1, 2]));
  expect(await routeTo(app.url)).toMatchObject({
    state: "sending",
    pauseNumber: 2,
  });
});

test("a fifth failed try that is also the third failure in a row leaves the event held, not Stuck", async () => {
  const app = apps.add();
  app.answer = ({ body }) => ({
    status: body.toString() === "bad" ? 500 : 200,
  });
  const { post, events, finished, routeTo } = await sendTo([app.url]);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 2,
  });
  await post("bad");
  await until(async () => (await routeTo(app.url)).failuresInARow === 2);
  await post("good");
  await until(async () => (await routeTo(app.url)).state === "paused");

  const bad = async () => (await events())[0]?.deliveries[0];
  expect(bodies(app.requests).filter((body) => body === "bad")).toHaveLength(5);
  expect(await bad()).toMatchObject({
    state: "waiting",
    triesLeft: 0,
    finishedAt: null,
  });
  app.answer = undefined;
  await finished();
  expect(await bad()).toMatchObject({ state: "delivered" });
});

test("an app that is failing and paused does not delay or fail the same events at another app", async () => {
  const [failing, working] = [apps.add(), apps.add()];
  failing.switch = "failing";
  const { post, events, routeTo } = await sendTo([failing.url, working.url]);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
  });
  for (let sent = 0; sent < 20; sent += 1) {
    await post();
    await sleep(150);
  }
  await until(() => working.requests.length === 20);

  expect((await routeTo(failing.url)).state).toBe("paused");
  expect(await routeTo(working.url)).toMatchObject({
    state: "sending",
    pauseNumber: 0,
  });
  const waits = (await events()).map(({ receivedAt, deliveries }) => {
    const [, atWorking] = deliveries;
    expect(atWorking).toMatchObject({
      state: "delivered",
      tries: [{ outcome: "success" }],
    });
    return (
      (atWorking?.tries[0]?.startedAt.getTime() ?? Infinity) -
      receivedAt.getTime()
    );
  });
  expect(Math.max(...waits)).toBeLessThan(500);
});

test("events of one sender getting through do not stop the route of another from being paused", async () => {
  const app = apps.add();
  app.answer = ({ body }) => ({
    status: body.toString() === "from Stripe" ? 500 : 200,
  });
  const { post, addPoster, routesTo } = await sendTo([app.url]);
  const postFromShopify = await addPoster("shopify");
  await runWorker({
    secondsBetweenTries: [600, 600, 600, 600],
    secondsBetweenChecks: 600,
  });
  for (let sent = 1; sent <= 3; sent += 1) {
    await post("from Stripe");
    await postFromShopify("from Shopify");
    await until(() => app.requests.length === 2 * sent && app.open === 0);
  }

  await expect
    .poll(() => routesTo(app.url))
    .toMatchObject([
      { sender: { kind: "stripe" }, state: "paused", failuresInARow: 3 },
      { sender: { kind: "shopify" }, state: "sending", failuresInARow: 0 },
    ]);
  await postFromShopify("from Shopify");
  await until(() => app.requests.length === 7);
});

test("events are saved at the usual speed while the worker keeps the route locked with its checks", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, routeTo } = await sendTo([app.url]);
  await runWorker({
    secondsBetweenTries: [600, 600, 600, 600],
    secondsBetweenChecks: 0,
  });
  for (let sent = 0; sent < 3; sent += 1) await post();
  await until(async () => (await routeTo(app.url)).state === "paused");
  // Every step of a check now holds its lock for a quarter of a second.
  await pool.query(`
    create function slow() returns trigger language plpgsql as $$ begin perform pg_sleep(0.25); return new; end $$;
    create trigger slow before update on "Route" for each row execute function slow()`);
  try {
    const checksBefore = app.requests.length;
    const started = Date.now();
    for (let batch = 0; batch < 20; batch += 1)
      await Promise.all(Array.from({ length: 10 }, () => post()));
    const took = Date.now() - started;
    console.log(`200 saves took ${String(took)} ms`);
    expect(took).toBeLessThan(4_000);
    await until(() => app.requests.length > checksBefore);
  } finally {
    await pool.query("drop function slow cascade");
  }
  expect((await routeTo(app.url)).held).toBe(203);
});

test("a try lost to a killed worker is not counted as a failure, and a lost check is followed by the next one", async () => {
  const [flaky, paused] = [apps.add(), apps.add()];
  const toFlaky = await sendTo([flaky.url]);
  const toPaused = await sendTo([paused.url]);
  flaky.answer = ({ body }) =>
    body.toString() === "hangs"
      ? { status: 200, afterMs: 60_000 }
      : { status: 500 };
  paused.answer = () =>
    paused.requests.length > 3
      ? { status: 200, afterMs: 60_000 }
      : { status: 500 };
  const rules = {
    secondsBetweenTries: [600, 600, 600, 600],
    secondsBetweenChecks: 1,
  };
  const first = await runWorker(rules);
  for (const body of ["1", "2", "3"]) await toPaused.post(body);
  await toFlaky.post("fails");
  await toFlaky.post("hangs");
  await until(
    () => paused.requests.length === 4 && flaky.requests.length === 2,
  );
  await until(
    async () => (await toFlaky.routeTo(flaky.url)).failuresInARow === 1,
  );
  await first.kill();
  flaky.answer = () => ({ status: 500 });
  paused.answer = undefined;
  await runWorker(rules);
  await until(() => flaky.requests.length === 3, 30_000);
  await toPaused.finished(30_000);

  await expect
    .poll(() => toFlaky.routeTo(flaky.url))
    .toMatchObject({
      state: "sending",
      failuresInARow: 2,
    });
  const [, hangs] = await toFlaky.events();
  expect(hangs?.deliveries[0]).toMatchObject({
    triesLeft: 3,
    tries: [
      {
        outcome: "no_reply_recorded",
        reason: "No reply recorded. Our worker restarted. Sent again.",
      },
      { outcome: "failure" },
    ],
  });
  const checks = (await toPaused.events()).map(({ deliveries: [one] }) =>
    one?.tries.filter(({ kind }) => kind === "check"),
  );
  // The lost check was with event 1. The next one went out with event 2 and brought the route back.
  expect(checks).toMatchObject([
    [
      {
        outcome: "no_reply_recorded",
        reason: "No reply recorded. Our worker restarted.",
      },
    ],
    [{ outcome: "success" }],
    [],
  ]);
}, 60_000);

test("a check whose start was saved without the worker hearing so is not blamed on a restart", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, onlyDelivery, finished, routeTo } = await sendTo([app.url]);
  const gate = await openGate(databaseUrl);
  const running = await runWorker(
    { secondsBetweenTries: [1, 1, 1, 1], secondsBetweenChecks: 1 },
    gate.url,
  );
  await post();
  await until(async () => (await routeTo(app.url)).state === "paused");
  app.switch = "working";
  gate.loseAnswerToCommitAfter('INSERT INTO "public"."Try"');
  await finished();
  expect(running.errors()).toContain("A try was not started");
  await running.stop();
  await gate.close();

  expect(app.requests).toHaveLength(4);
  expect((await onlyDelivery()).delivery.tries).toMatchObject([
    { kind: "normal" },
    { kind: "normal" },
    { kind: "normal" },
    { kind: "check", outcome: "success" },
  ]);
});

test("a check takes one of the 3 sends open per app, and goes ahead of the events that wait for one", async () => {
  const app = apps.add();
  app.answer = ({ body }) =>
    body.toString() === "from Stripe"
      ? { status: 500 }
      : // Not all at once, so that one place comes free before the others.
        { status: 200, afterMs: 2_500 + 500 * app.open };
  const { post, addPoster, routesTo, finished } = await sendTo([app.url]);
  const postFromShopify = await addPoster("shopify");
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 2,
  });
  await post("from Stripe");
  await until(async () => (await routesTo(app.url))[0]?.state === "paused");
  for (let sent = 0; sent < 6; sent += 1) await postFromShopify("from Shopify");
  await until(() => app.requests.length >= 3 + 3 + 2);

  // The check was due while the first 3 from Shopify were open.
  expect(bodies(app.requests.slice(3, 8))).toEqual([
    "from Shopify",
    "from Shopify",
    "from Shopify",
    "from Stripe",
    "from Shopify",
  ]);
  expect(app.mostOpen).toBe(3);
  app.answer = undefined;
  await finished();
}, 20_000);
