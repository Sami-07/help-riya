import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import {
  apps,
  CLOCK_SLACK_MS,
  databaseUrl,
  openJobs,
  pool,
  prisma,
  runWorker,
  secondShortest,
  sendTo,
  until,
} from "./event-path.ts";
import { openGate } from "./gate.ts";

const bodies = (requests: { body: Buffer }[]) =>
  requests.map(({ body }) => body.toString());

/** Waits until the next check is saved. Returns how many seconds after that save it was set to go out. */
async function nextCheckIsIn() {
  const waits = async () => {
    const { rows } = await pool.query<{ seconds: number }>(
      "select extract(epoch from start_after - created_on)::float as seconds from pgboss.job where data ? 'routeId' and state = 'created'",
    );
    return rows.map(({ seconds }) => seconds);
  };
  await until(async () => (await waits()).length === 1);
  return (await waits())[0];
}

/** Makes the next check due, whatever the clock of Postgres does. */
const makeCheckDue = () =>
  pool.query(
    "update pgboss.job set start_after = now() - interval '1 hour' where data ? 'routeId' and state = 'created'",
  );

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
  await until(() => app.requests.length >= 3 + 5, 14_000);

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
  expect(Math.min(...gaps)).toBeGreaterThan(750);
  expect(secondShortest(gaps)).toBeLessThan(1_500);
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
  await runWorker({ secondsBetweenTries: [1, 1, 1, 1] });
  await post();
  await until(async () => (await routeTo(app.url)).state === "paused");

  const pauseLasts = (minutes: number) =>
    prisma.route.updateMany({
      data: { pausedAt: new Date(Date.now() - minutes * 60_000) },
    });
  const waits = [await nextCheckIsIn()];
  for (const minutes of [0, 29, 31, 3 * 24 * 60 - 1]) {
    await pauseLasts(minutes);
    const before = app.requests.length;
    await makeCheckDue();
    // Its signal wakes the worker.
    await post();
    await until(() => app.requests.length === before + 1);
    waits.push(await nextCheckIsIn());
  }
  // From the start of one check to the next, so a little of each wait is over when it is saved.
  for (const [index, set] of [60, 60, 60, 300, 300].entries()) {
    expect(waits[index]).toBeLessThanOrEqual(set);
    expect(waits[index]).toBeGreaterThan(set - 30);
  }

  await pauseLasts(3 * 24 * 60 + 1);
  await makeCheckDue();
  const sent = app.requests.length;
  for (let after = 0; after < 2; after += 1) {
    await post();
    await until(async () => (await openJobs()).length === 0);
  }
  expect(app.requests).toHaveLength(sent);
  expect(await routeTo(app.url)).toMatchObject({
    state: "paused",
    checkingStoppedAt: expect.any(Date) as Date,
    held: 7,
  });
});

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
  // pg-boss takes the oldest job first among those of one priority. Here a job looks older the later it was made.
  await pool.query(`
    create sequence made;
    create function look_older() returns trigger language plpgsql as $$
      begin new.created_on := new.created_on - nextval('made') * interval '1 second'; return new; end $$;
    create trigger look_older before insert on pgboss.job for each row execute function look_older()`);
  app.answer = () => ({ status: 200, afterMs: 200 });
  await until(() => app.requests.length >= 7);
  await post("new");
  await finished();
  await pool.query("drop function look_older cascade; drop sequence made");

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

test("a held event whose job is slow to be taken is not overtaken by the ones after it", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, finished, routeTo } = await sendTo([app.url]);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
    openTriesPerApp: 1,
  });
  await post("1");
  await until(async () => (await routeTo(app.url)).state === "paused");
  for (const body of ["2", "3", "4", "5", "6"]) await post(body);
  await until(async () => (await openJobs()).length === 1);

  // The first job that pg-boss gives out after the catch-up, the one of the oldest event, does not reach the worker yet.
  await pool.query(`
    create sequence taken;
    create function wait() returns trigger language plpgsql as $$
      begin if nextval('taken') = 1 then perform pg_advisory_xact_lock_shared(1); end if; return new; end $$;
    create trigger wait before update on pgboss.job for each row
      when (old.state < 'active' and new.state = 'active' and new.data ? 'deliveryId') execute function wait()`);
  const holder = await pool.connect();
  try {
    await holder.query("select pg_advisory_lock(1)");
    const check = app.requests.length;
    app.switch = "working";
    await until(async () => (await routeTo(app.url)).state === "sending");
    // Its signal wakes the rest of the worker.
    await post("new");
    await until(() => app.requests.length > check + 1);
    await holder.query("select pg_advisory_unlock(1)");
    await finished();

    const sent = bodies(app.requests.slice(check + 1));
    expect(sent).toHaveLength(6);
    expect(sent).toEqual([...sent.slice(0, -1).toSorted(), "new"]);
  } finally {
    holder.release(true);
    await pool.query("drop function wait cascade; drop sequence taken");
  }
});

test("an event that arrives while the check's reply is being saved goes out after the held ones", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, finished, routeTo } = await sendTo([app.url]);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
    openTriesPerApp: 2,
  });
  await post("1");
  await until(async () => (await routeTo(app.url)).state === "paused");
  for (const body of ["2", "3", "4", "5", "6"]) await post(body);
  await until(async () => (await openJobs()).length === 1);

  // The save of the accepted check stops here, with the route locked, until the new event's job waits for that lock.
  await pool.query(`
    create function wait() returns trigger language plpgsql as $$
      begin perform pg_advisory_xact_lock_shared(1); return new; end $$;
    create trigger wait before update on "Try" for each row when (new.outcome = 'success') execute function wait()`);
  const holder = await pool.connect();
  try {
    await holder.query("select pg_advisory_lock(1)");
    const waitingFor = async (query: string) => {
      const { rowCount } = await pool.query(
        "select from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query ilike $1",
        [query],
      );
      return rowCount === 1;
    };
    const check = app.requests.length;
    app.switch = "working";
    await until(() => waitingFor('update%"Try"%'));
    await post("new");
    await until(
      async () =>
        (await waitingFor('update%"Try"%')) &&
        (await waitingFor('%"Route"%for no key update')),
    );
    await holder.query("select pg_advisory_unlock(1)");
    await finished();

    // Two are open at a time, so the last two may reach the app in either order.
    const sent = bodies(app.requests.slice(check + 1));
    expect(sent).toHaveLength(6);
    expect(sent.slice(-2)).toContain("new");
  } finally {
    holder.release(true);
    await pool.query("drop function wait cascade");
  }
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
  await makeCheckDue();
  await until(async () => (await routeTo(app.url)).state === "sending");
  // Not the app's open requests: the held events are going out again by now.
  expect((await events())[0]?.deliveries[0]?.tries).toMatchObject([
    { outcome: null },
  ]);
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

test("a last try lost to a killed worker gives its event a fresh 5 tries when the route has recovered by then", async () => {
  const app = apps.add();
  app.answer = ({ body }) =>
    body.toString() === "lost"
      ? { status: 200, afterMs: 60_000 }
      : { status: 500 };
  const { post, events, finished, routeTo } = await sendTo([app.url]);
  await post("lost");
  await prisma.delivery.updateMany({ data: { triesLeft: 1 } });
  const rules = {
    secondsBetweenTries: [600, 600, 600, 600],
    secondsBetweenChecks: 1,
    openTriesPerApp: 5,
  };
  const first = await runWorker(rules);
  await until(() => app.open === 1);
  for (const body of ["1", "2", "3"]) await post(body);
  await until(async () => (await routeTo(app.url)).state === "paused");
  await first.kill();
  app.answer = undefined;
  await runWorker(rules);
  const lost = async () => (await events())[0]?.deliveries[0];
  await until(async () => (await routeTo(app.url)).state === "sending");
  expect((await lost())?.tries).toMatchObject([{ outcome: null }]);
  await finished(30_000);

  expect(await lost()).toMatchObject({
    state: "delivered",
    triesLeft: 4,
    tries: [
      {
        outcome: "no_reply_recorded",
        reason: "No reply recorded. Our worker restarted. Sent again.",
      },
      { outcome: "success" },
    ],
  });
}, 45_000);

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

test("a pause during a long catch-up takes the job of the catch-up's next step with it", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, finished, routeTo } = await sendTo([app.url]);
  await runWorker({ secondsBetweenChecks: 1, deliveriesPerCatchUpStep: 4 });
  for (let sent = 0; sent < 12; sent += 1) await post();
  await until(async () => (await routeTo(app.url)).state === "paused");
  // The next step is still waiting when the route is paused again.
  await pool.query(`
    create function wait() returns trigger language plpgsql as $$
      begin new.start_after := new.start_after + interval '4 seconds'; return new; end $$;
    create trigger wait before insert on pgboss.job for each row when (new.data ? 'catchUpAfter') execute function wait()`);
  try {
    app.answer = () => {
      app.answer = undefined;
      return { status: 200 };
    };
    await until(async () => (await routeTo(app.url)).pauseNumber === 2);
    const { rows } = await pool.query(
      "select data from pgboss.job where data ? 'catchUpAfter' and state < 'completed'",
    );
    expect(rows).toEqual([]);
  } finally {
    await pool.query("drop function wait cascade");
  }
  app.switch = "working";
  await finished();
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
  // A job that is due at once stays due when the clock of Postgres jumps back.
  await pool.query(`
    create function due() returns trigger language plpgsql as $$
      begin new.start_after := new.start_after - interval '1 hour'; return new; end $$;
    create trigger due before insert on pgboss.job for each row when (new.start_after <= now()) execute function due()`);
  for (let sent = 0; sent < 20; sent += 1) {
    await post();
    await sleep(150);
  }
  await until(() => working.requests.length === 20);
  await pool.query("drop function due cascade");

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
  expect(Math.max(...waits)).toBeLessThan(500 + CLOCK_SLACK_MS);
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

test("a try that was not sent, and whose route is paused by then, says so and uses none up", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, events, finished, routeTo } = await sendTo([app.url]);
  const gate = await openGate(databaseUrl);
  const running = await runWorker(
    { secondsBetweenTries: [600, 600, 600, 600], secondsBetweenChecks: 2 },
    gate.url,
  );
  for (const body of ["1", "2"]) await post(body);
  await until(async () => (await routeTo(app.url)).failuresInARow === 2);
  gate.loseAnswerToCommitAfter('INSERT INTO "public"."Try"');
  await post("not sent");
  await until(() => running.errors().includes("A try was not started"));
  await post("4");
  await until(async () => (await routeTo(app.url)).state === "paused");
  app.switch = "working";
  await finished();
  await running.stop();
  await gate.close();

  const notSent = (await events())[2]?.deliveries[0];
  expect(notSent).toMatchObject({
    triesLeft: 4,
    tries: [
      {
        outcome: "no_reply_recorded",
        reason: "Not sent. Our database did not answer.",
      },
      { outcome: "success" },
    ],
  });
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
    secondsBetweenChecks: 5,
  });
  await post("from Stripe");
  await until(async () => (await routesTo(app.url))[0]?.state === "paused");
  for (let sent = 0; sent < 6; sent += 1) await postFromShopify("from Shopify");
  await until(() => app.open === 3);
  // The check comes due while the first 3 are open. Left alone it may be late, as the clock of Postgres can jump back.
  const { rowCount } = await makeCheckDue();
  expect(rowCount).toBe(1);
  await until(() => app.requests.length >= 3 + 3 + 2);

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
