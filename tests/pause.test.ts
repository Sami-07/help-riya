import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import {
  apps,
  openJobs,
  pool,
  runWorker,
  sendTo,
  until,
} from "./event-path.ts";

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
    expect(gap).toBeGreaterThan(750);
    expect(gap).toBeLessThan(1_700);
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
    secondsBetweenLaterChecks: 2,
    checkingStopsAfterSeconds: 8,
  });
  await post();
  await until(
    async () => (await routeTo(app.url)).checkingStoppedAt !== null,
    16_000,
  );
  const pausedAt = (await routeTo(app.url)).pausedAt?.getTime() ?? 0;
  const checks = app.requests.slice(3).map(({ at }) => (at - pausedAt) / 1000);
  // After 1, 2, 3, 5 and 7 seconds.
  expect(checks.map((seconds) => Math.round(seconds))).toEqual([1, 2, 3, 5, 7]);

  await post();
  await until(async () => (await openJobs()).length === 0);
  expect(app.requests).toHaveLength(3 + 5);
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
