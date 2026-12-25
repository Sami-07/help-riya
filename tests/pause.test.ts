import { setTimeout as sleep } from "node:timers/promises";
import { expect, onTestFinished, test } from "vitest";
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
  worker,
} from "./event-path.ts";
import { openGate } from "./gate.ts";

const bodies = (requests: { body: Buffer }[]) =>
  requests.map(({ body }) => body.toString());

/** Waits until the next check of the route is saved. Returns how many seconds after that save it was set to go out. */
async function nextCheckIsIn(routeId: string) {
  const waits = async () => {
    const { rows } = await pool.query<{ seconds: number }>(
      "select extract(epoch from start_after - created_on)::float as seconds from pgboss.job where data ->> 'routeId' = $1 and state = 'created'",
      [routeId],
    );
    return rows.map(({ seconds }) => seconds);
  };
  await until(async () => (await waits()).length === 1);
  return (await waits())[0];
}

/** Makes the next check of every route due, whatever the clock of Postgres does. */
const makeCheckDue = () =>
  pool.query(
    "update pgboss.job set start_after = now() - interval '1 hour' where data ? 'routeId' and state = 'created'",
  );

/** For the rest of the test, a job that is due at once stays due when the clock of Postgres jumps back. */
async function keepDueJobsDue() {
  await pool.query(`
    create function due() returns trigger language plpgsql as $$
      begin new.start_after := new.start_after - interval '1 hour'; return new; end $$;
    create trigger due before insert on pgboss.job for each row when (new.start_after <= now()) execute function due()`);
  onTestFinished(async () => {
    await pool.query("drop function due cascade");
  });
}

/** Something that is over once the test says so. */
function openEnd() {
  let end = () => {};
  const over = new Promise<void>((resolve) => (end = resolve));
  return { over, end };
}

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
  const [earlier, later] = [apps.add(), apps.add()];
  for (const app of [earlier, later]) app.switch = "failing";
  const { post, routeTo } = await sendTo([earlier.url, later.url]);
  await runWorker({ secondsBetweenTries: [1, 1, 1, 1] });
  await post();
  const routes = () =>
    Promise.all([earlier, later].map(({ url }) => routeTo(url)));
  await until(async () =>
    (await routes()).every(({ state }) => state === "paused"),
  );

  const ids = (await routes()).map(({ id }) => id);
  const pauseStarts = async () =>
    (await routes()).map(({ pausedAt }) => pausedAt);
  const requests = () =>
    [earlier, later].map(({ requests }) => requests.length);
  const nextChecks = () => Promise.all(ids.map(nextCheckIsIn));
  const waits = [await nextChecks()];
  let starts = await pauseStarts();
  /** Moves the start of both pauses. Only the test may do that: the worker leaves it as it was. */
  const pausesLast = async (minutes: number[]) => {
    expect(await pauseStarts()).toEqual(starts);
    starts = minutes.map((one) => new Date(Date.now() - one * 60_000));
    for (const [index, id] of ids.entries())
      await prisma.route.update({
        where: { id },
        data: { pausedAt: starts[index] },
      });
  };
  const DAYS_3 = 3 * 24 * 60;
  for (const minutes of [
    [0, 0],
    [29, 1],
    [31, 29],
    [DAYS_3 - 1, 31],
  ]) {
    const before = requests();
    await post();
    await until(async () => (await openJobs()).length === ids.length);
    // The worker is awake, and a check that is not due yet does not go out.
    expect(requests()).toEqual(before);
    await pausesLast(minutes);
    await makeCheckDue();
    // Its signal wakes the worker.
    await post();
    await until(() =>
      requests().every((count, index) => count === (before[index] ?? 0) + 1),
    );
    waits.push(await nextChecks());
  }
  // From the start of one check to the next, so a little of each wait is over when it is saved.
  for (const [index, set] of [
    [60, 60],
    [60, 60],
    [60, 60],
    [300, 60],
    [300, 300],
  ].entries())
    for (const [route, seconds] of set.entries()) {
      expect(waits[index]?.[route]).toBeLessThanOrEqual(seconds);
      expect(waits[index]?.[route]).toBeGreaterThan(seconds - 15);
    }

  const [sentToEarlier = 0, sentToLater = 0] = requests();
  await pausesLast([DAYS_3 + 1, DAYS_3 - 1]);
  await makeCheckDue();
  await post();
  await until(() => later.requests.length === sentToLater + 1);
  await nextCheckIsIn(ids[1] ?? "");
  await until(async () => (await openJobs()).length === 1);
  expect((await routes()).map((one) => one.checkingStoppedAt)).toEqual([
    expect.any(Date),
    null,
  ]);
  await pausesLast([DAYS_3 + 1, DAYS_3 + 1]);
  await makeCheckDue();
  for (let after = 0; after < 2; after += 1) {
    await post();
    await until(async () => (await openJobs()).length === 0);
  }
  expect(requests()).toEqual([sentToEarlier, sentToLater + 1]);
  for (const route of await routes())
    expect(route).toMatchObject({
      state: "paused",
      checkingStoppedAt: expect.any(Date) as Date,
      held: 12,
    });
}, 35_000);

test("a check reaches the app when it is due, at the first pace and at the later one", async () => {
  const failing = [apps.add(), apps.add()];
  for (const app of failing) app.switch = "failing";
  const { post, routeTo } = await sendTo(failing.map(({ url }) => url));
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 2,
    secondsBetweenLaterChecks: 4,
  });
  await post();
  const routes = () => Promise.all(failing.map(({ url }) => routeTo(url)));
  await until(async () =>
    (await routes()).every(({ state }) => state === "paused"),
  );
  await until(() => failing.every(({ requests }) => requests.length > 3));
  await prisma.route.updateMany({
    data: { pausedAt: new Date(Date.now() - 31 * 60_000) },
  });

  const ids = (await routes()).map(({ id }) => id);
  // By the clock of Postgres alone: how long each check was to wait, and how long after the one before it went out.
  const checksOf = async (routeId: string) => {
    const { rows } = await pool.query<{ asked: number; waited: number }>(
      `select extract(epoch from start_after - created_on)::float as asked,
        extract(epoch from started_on - least(created_on, lag(started_on) over (order by created_on)))::float as waited
      from pgboss.job where data ->> 'routeId' = $1 and started_on is not null order by created_on`,
      [routeId],
    );
    return rows.map(({ asked, waited }) => ({
      pace: asked > 2 ? 4 : 2,
      waited,
    }));
  };
  const checks = () => Promise.all(ids.map(checksOf));
  await until(
    async () =>
      (await checks()).every(
        (ofRoute) => ofRoute.filter(({ pace }) => pace === 4).length >= 2,
      ),
    20_000,
  );
  await worker?.stop();
  const waits = await checks();
  for (const [index, ofRoute] of waits.entries()) {
    expect(ofRoute[0]?.pace).toBe(2);
    expect(failing[index]?.requests).toHaveLength(3 + ofRoute.length);
  }
  const isOnTime = (ofRoute: { pace: number; waited: number }[]) =>
    ofRoute.every(
      ({ pace, waited }) => waited > pace - 0.25 && waited < pace + 1.5,
    );
  // One of the routes may have had a late job.
  expect(waits.filter(isOnTime), JSON.stringify(waits)).not.toEqual([]);
}, 35_000);

test("an accepted check brings the route back, and every held event goes out oldest first with a fresh 5 tries", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, events, finished, routeTo } = await sendTo([app.url]);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 600,
    // Side by side, requests would reach the app in any order.
    openTriesPerApp: 1,
  });
  await post("1");
  await until(async () => (await routeTo(app.url)).state === "paused");
  await makeCheckDue();
  for (const body of ["2", "3", "4", "5", "6", "7"]) await post(body);
  // The three tries that paused the route and one check, with event 1.
  await until(() => app.requests.length === 4);
  await nextCheckIsIn((await routeTo(app.url)).id);
  // Every event has given up its first job, so the catch-up makes the ones that count here.
  await until(async () => (await openJobs()).length === 1);
  // pg-boss takes the oldest job first among those of one priority. Here a job looks older the later it was made.
  await pool.query(`
    create sequence made;
    create function look_older() returns trigger language plpgsql as $$
      begin new.created_on := new.created_on - nextval('made') * interval '1 second'; return new; end $$;
    create trigger look_older before insert on pgboss.job for each row execute function look_older()`);
  onTestFinished(async () => {
    await pool.query("drop function look_older cascade; drop sequence made");
  });
  app.answer = () => ({ status: 200, afterMs: 200 });
  await makeCheckDue();
  await post("8");
  await until(() => app.requests.length >= 7);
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

test("sending or holding an event reads only a few deliveries, however many are saved, held or due", async () => {
  const [working, failing] = [apps.add(), apps.add()];
  failing.switch = "failing";
  // The paused route has the lower ID, so that its events come first when the look forgets the route.
  const toFailing = await sendTo([failing.url]);
  const toWorking = await sendTo([working.url]);
  // What autovacuum reads would be counted as the worker's.
  await pool.query('alter table "Delivery" set (autovacuum_enabled = false)');
  onTestFinished(async () => {
    await pool.query('alter table "Delivery" reset (autovacuum_enabled)');
  });
  const rules = {
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 600,
  };
  const first = await runWorker(rules);
  await toFailing.post();
  await until(
    async () => (await toFailing.routeTo(failing.url)).state === "paused",
  );
  await first.stop();

  const MANY = 10_000;
  const save = (state: "delivered" | "waiting", route: "sending" | "paused") =>
    pool.query(`
      with route as (select * from "Route" where state = '${route}'), event as (
        insert into "Event" (id, "accountId", "senderId", "receivedAt", body, headers)
        select gen_random_uuid(), "accountId", sender.id, now(), '${state}', '[]'
        from route join "Sender" sender on sender.id = "senderId", generate_series(1, ${String(MANY)})
        returning id
      )
      insert into "Delivery" (id, "eventId", "routeId", "appId", state, "triesLeft", "resentAt", "outageId")
      select gen_random_uuid(), event.id, route.id, "appId", '${state}', 5, '{}', "outageId" from event, route`);
  /** The rows of "Delivery" that were read, and the pages of the index of the ones that are due. */
  const readSoFar = async () => {
    const { rows } = await pool.query<{ deliveries: number; pages: number }>(`
      select (seq_tup_read + idx_tup_fetch)::int as deliveries, (idx_blks_read + idx_blks_hit)::int as pages
      from pg_stat_user_tables join pg_statio_user_indexes using (relid)
      where indexrelname = 'Delivery_due_by_route'`);
    return rows[0] ?? { deliveries: Infinity, pages: Infinity };
  };
  const counted = new URL(databaseUrl);
  counted.searchParams.set("application_name", "counted");
  /** A new worker reads only a few until this event is sent or held, and only the next check is left. */
  const readsFew = async (post?: () => Promise<void>) => {
    // This connection reports what the test itself has read at once, so that it is not taken for the worker's.
    await pool.query("select pg_stat_force_next_flush()");
    const before = await readSoFar();
    const running = await runWorker(rules, counted.href);
    await post?.();
    await until(async () => (await openJobs()).length === 1);
    await running.stop();
    // The worker's connections report before they are gone.
    await until(async () => {
      const { rowCount } = await pool.query(
        "select from pg_stat_activity where application_name = 'counted'",
      );
      return rowCount === 0;
    });
    const { deliveries, pages } = await readSoFar();
    const read = {
      deliveries: deliveries - before.deliveries,
      pages: pages - before.pages,
    };
    expect(read.deliveries).toBeLessThan(100);
    expect(read.pages).toBeLessThan(30);
  };
  await save("delivered", "sending");
  await save("waiting", "paused");
  await save("waiting", "sending");
  await pool.query('analyze "Delivery"');
  await readsFew(toWorking.post);
  await readsFew(toFailing.post);

  // All are due now, also older ones on the paused route, and Postgres has not counted them again yet.
  await pool.query(
    `update "Delivery" set "nextTryAt" = now(), "jobId" = gen_random_uuid() where state = 'waiting'`,
  );
  await readsFew(toWorking.post);
  // Now they are counted, and lie in the order they were saved in, as without the update of this test.
  await pool.query(
    'cluster "Delivery" using "Delivery_number_key"; analyze "Delivery"',
  );
  await readsFew(toWorking.post);
  // The usual case: the job that comes up is the one of the oldest.
  await toWorking.post();
  await pool.query(`
    with newest as (
      update "Delivery" delivery set "jobId" = null, "nextTryAt" = null
      from "Delivery" old where old.id = delivery.id and delivery.number = (select max(number) from "Delivery")
      returning delivery."routeId", old."jobId"
    )
    update "Delivery" delivery set "jobId" = newest."jobId"
    from newest where number = (
      select min(number) from "Delivery"
      where state = 'waiting' and "nextTryAt" is not null and "routeId" = newest."routeId"
    )`);
  await readsFew();
  const { rows: oldest } = await pool.query<{ id: string }>(`
    select event.id from "Delivery" join "Event" event on event.id = "eventId"
    where "routeId" = (select id from "Route" where state = 'sending') and body = 'waiting'
    order by number limit 3`);
  expect(working.requests.slice(1).map(({ eventId }) => eventId)).toEqual(
    oldest.map(({ id }) => id),
  );
  // Their jobs were never made, so nothing would ever send the rest.
  await pool.query(
    `update "Delivery" set state = 'delivered', "jobId" = null, "nextTryAt" = null where state = 'waiting'`,
  );
}, 45_000);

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
  const { over: after, end: answerTheLate } = openEnd();
  app.answer = ({ body }) => {
    if (body.toString() === "late success") return { status: 200, after };
    if (body.toString() === "late failure") return { status: 500, after };
    return { status: 500 };
  };
  const { post, events, routeTo } = await sendTo([app.url]);
  await keepDueJobsDue();
  await runWorker({ secondsBetweenChecks: 600, openTriesPerApp: 5 });
  for (const body of ["late success", "late failure"]) await post(body);
  await until(() => app.open === 2);
  for (const body of ["1", "2", "3"]) await post(body);
  await until(async () => (await routeTo(app.url)).state === "paused");
  expect(app.open).toBe(2);
  const atThePause = await routeTo(app.url);
  answerTheLate();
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
  const { lastReply, last24Hours, ...route } = await routeTo(app.url);
  expect(route).toMatchObject({ state: "paused", failuresInARow: 3, held: 4 });
  // One of the 5 that were held is Delivered by now.
  expect(atThePause).toMatchObject({ ...route, waiting: 5, held: 5 });
  expect(last24Hours).toMatchObject({ arrived: 5, delivered: 1 });
  expect(lastReply?.finishedAt).toEqual(
    [success, failure]
      .map((one) => one?.tries[0]?.finishedAt)
      .toSorted((one, other) => Number(other) - Number(one))[0],
  );
});

test("a late failure on a route that is sending again gives its event a fresh 5 tries", async () => {
  const app = apps.add();
  const { over: after, end: answerTheLate } = openEnd();
  app.answer = ({ body }) =>
    body.toString() === "late" && app.requests.length === 1
      ? { status: 500, after }
      : { status: 500 };
  const { post, onlyDelivery, events, finished, routeTo } = await sendTo([
    app.url,
  ]);
  await keepDueJobsDue();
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
  // Not the app's open requests: the held events are going out again by now.
  expect((await events())[0]?.deliveries[0]?.tries).toMatchObject([
    { outcome: null },
  ]);
  answerTheLate();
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
  const { over: goodIsIn, end: answerTheThird } = openEnd();
  const triesOfBad = () =>
    bodies(app.requests).filter((body) => body === "bad").length;
  app.answer = ({ body }) => {
    if (body.toString() !== "bad") return { status: 200 };
    return { status: 500, after: triesOfBad() === 3 ? goodIsIn : undefined };
  };
  const { post, events, finished, routeTo } = await sendTo([app.url]);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 600,
  });
  await post("bad");
  await until(async () => (await routeTo(app.url)).failuresInARow === 2);
  await post("good");
  await until(async () => (await routeTo(app.url)).failuresInARow === 0);
  answerTheThird();
  await until(async () => (await routeTo(app.url)).state === "paused");

  const bad = async () => (await events())[0]?.deliveries[0];
  expect(triesOfBad()).toBe(5);
  expect(await bad()).toMatchObject({
    state: "waiting",
    triesLeft: 0,
    finishedAt: null,
  });
  app.answer = undefined;
  await makeCheckDue();
  // Its signal wakes the worker.
  await post("good");
  await finished();
  expect(await bad()).toMatchObject({ state: "delivered" });
});

test("an app that is failing and paused does not delay or fail the same events at another app", async () => {
  const [failing, working] = [apps.add(), apps.add()];
  failing.switch = "failing";
  const { post, events, routeTo } = await sendTo([failing.url, working.url]);
  await keepDueJobsDue();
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
