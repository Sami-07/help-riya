import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import { apps, openJobs, runWorker, sendTo, until } from "./event-path.ts";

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
