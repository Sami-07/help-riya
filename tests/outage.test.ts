import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, expect, test, vi } from "vitest";
import { pauseApp, turnRouteOff } from "database/controls";
import { openQueue } from "database/open-queue";
import { endOutageIfOver, findOutage, findOutages } from "database/outage";
import { resendDeliveries } from "database/resend";
import { apps, pool, prisma, runWorker, sendTo, until } from "./event-path.ts";

const queue = openQueue(pool, "pgboss");
afterAll(() => queue.stop());

const payment = (email?: string) =>
  JSON.stringify({ data: { object: { receipt_email: email } } });

const waitingForALock = async () => {
  const { rows } = await pool.query(
    "select from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
  );
  return rows.length;
};

/** Every save that one of these triggers stops waits at the gate while it is shut. */
async function withGate(
  triggers: string,
  run: (shut: () => Promise<unknown>, open: () => Promise<unknown>) => unknown,
) {
  await pool.query(`
    create function wait_at_gate() returns trigger language plpgsql as $$ begin perform pg_advisory_xact_lock_shared(37); return new; end $$;
    ${triggers}`);
  const gate = await pool.connect();
  try {
    await run(
      () => gate.query("select pg_advisory_lock(37)"),
      () => gate.query("select pg_advisory_unlock(37)"),
    );
  } finally {
    gate.release(true);
    await pool.query("drop function wait_at_gate cascade");
  }
}

const RESUME_STOPS = `create trigger wait_at_gate before update on "Route" for each row
  when (new.state = 'sending' and old.state = 'paused') execute function wait_at_gate();`;

/** Posts events until the jobs of two wait for the save that ends the pause, and returns how many it posted. */
async function postWhilePauseEnds(post: (body: string) => Promise<void>) {
  await until(async () => (await waitingForALock()) > 0);
  let posted = 0;
  await until(async () => {
    const waiting = await waitingForALock();
    if (waiting === 0 || waiting >= 3) return waiting >= 3;
    await post("late");
    posted += 1;
    return false;
  });
  return posted;
}

test("three failures in a row open one outage, and it is over once everything that waited is delivered", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, onlyDelivery, finished, routeTo, outagesOf } = await sendTo([
    app.url,
  ]);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 2,
  });
  await post(payment("asha@shop.in"));
  await until(async () => (await routeTo(app.url)).state === "paused");

  const { pausedAt } = await routeTo(app.url);
  const [firstTry] = (await onlyDelivery()).delivery.tries;
  const { open, last24Hours } = await outagesOf(app.url);
  expect(open).toMatchObject({
    app: { name: "Orders app" },
    startedAt: firstTry?.startedAt,
    pausedAt,
    endedAt: null,
    waited: 1,
    waiting: 1,
    delivered: 0,
    stuck: 0,
  });
  expect(last24Hours).toHaveLength(1);

  app.switch = "working";
  await finished();
  await until(async () => (await outagesOf(app.url)).open === null);
  const [over, ...others] = (await outagesOf(app.url)).last24Hours;
  expect(others).toEqual([]);
  expect(over).toMatchObject({
    id: open?.id,
    startedAt: firstTry?.startedAt,
    pausedAt,
    waited: 1,
    waiting: 0,
    delivered: 1,
    stuck: 0,
  });
  const { delivery } = await onlyDelivery();
  expect(over?.endedAt?.getTime()).toBeGreaterThanOrEqual(
    delivery.finishedAt?.getTime() ?? Infinity,
  );
  expect(over?.recoveredAt).toEqual(delivery.tries.at(-1)?.finishedAt);
  expect(over?.lastedMs).toBe(
    Number(over?.recoveredAt) - Number(firstTry?.startedAt),
  );
});

test("events whose turn had not come up before the app answered waited too, and one that arrives later did not", async () => {
  const app = apps.add();
  app.answer = ({ body }) =>
    body.toString() === "from Shopify"
      ? { status: 200, afterMs: 1_500 }
      : { status: 500 };
  const { post, addPoster, finished, routesTo, outagesOf } = await sendTo([
    app.url,
  ]);
  const postFromShopify = await addPoster("shopify");
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 3,
    // The events from Shopify are in front of the ones from Stripe that come after them.
    openTriesPerApp: 1,
    deliveriesPerCatchUpStep: 2,
  });
  await post("1");
  await until(async () => (await outagesOf(app.url)).open !== null);
  for (let sent = 0; sent < 4; sent += 1) await postFromShopify("from Shopify");
  for (const body of ["2", "3", "4"]) await post(body);
  expect((await outagesOf(app.url)).open).toMatchObject({
    waited: 4,
    waiting: 4,
  });
  app.answer = ({ body }) =>
    body.toString() === "from Shopify"
      ? { status: 200, afterMs: 1_500 }
      : { status: 200 };
  await until(async () => (await routesTo(app.url))[0]?.state === "sending");
  await post("new");
  await finished();
  await until(async () => (await outagesOf(app.url)).open === null);

  expect((await outagesOf(app.url)).last24Hours).toMatchObject([
    { waited: 4, delivered: 4 },
  ]);
}, 25_000);

test("two routes of one app that fail at overlapping times are one outage, from the first failure until neither is failing", async () => {
  const app = apps.add();
  const failing = new Set(["from Stripe"]);
  app.answer = ({ body }) => ({
    status: failing.has(body.toString()) ? 500 : 200,
  });
  const { post, addPoster, events, finished, routesTo, outagesOf } =
    await sendTo([app.url]);
  const postFromShopify = await addPoster("shopify");
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
  });
  await post("from Stripe");
  await until(async () => (await outagesOf(app.url)).open !== null);
  const { open } = await outagesOf(app.url);

  failing.add("from Shopify");
  for (let sent = 0; sent < 2; sent += 1) await postFromShopify("from Shopify");
  await until(async () => (await routesTo(app.url))[1]?.state === "paused");
  failing.delete("from Stripe");
  await until(async () => (await routesTo(app.url))[0]?.state === "sending");
  await until(async () => (await outagesOf(app.url)).open?.delivered === 1);
  expect(await outagesOf(app.url)).toMatchObject({
    open: { id: open?.id, waited: 3, waiting: 2 },
    last24Hours: [{ id: open?.id }],
  });

  failing.clear();
  await finished();
  await until(async () => (await outagesOf(app.url)).open === null);
  const { last24Hours } = await outagesOf(app.url);
  const deliveries = (await events()).flatMap((event) => event.deliveries);
  expect(last24Hours).toMatchObject([
    {
      id: open?.id,
      startedAt: deliveries[0]?.tries[0]?.startedAt,
      pausedAt: open?.pausedAt,
      waited: 3,
      delivered: 3,
    },
  ]);
  expect(last24Hours[0]?.endedAt?.getTime()).toBeGreaterThanOrEqual(
    Math.max(...deliveries.map(({ finishedAt }) => Number(finishedAt))),
  );
}, 25_000);

test("an outage starts with the first route to fail, also when another one is paused first", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, addPoster, events, routesTo, finished, outagesOf } =
    await sendTo([app.url]);
  const postFromShopify = await addPoster("shopify");
  // Stripe's route fails twice, and a third time only when the test posts another event.
  await runWorker({
    secondsBetweenTries: [1, 600, 1, 1],
    secondsBetweenChecks: 2,
  });
  await post("1");
  await until(async () => (await routesTo(app.url))[0]?.failuresInARow === 2);
  for (const body of ["2", "3", "4"]) await postFromShopify(body);
  await until(async () => (await outagesOf(app.url)).open !== null);

  expect(await routesTo(app.url)).toMatchObject([
    { state: "sending" },
    { state: "paused" },
  ]);
  const { open } = await outagesOf(app.url);
  const startedAt = (await events())[0]?.deliveries[0]?.tries[0]?.startedAt;
  expect(open?.startedAt).toEqual(startedAt);
  await post("5");
  await until(async () => (await routesTo(app.url))[0]?.state === "paused");
  app.switch = "working";
  await finished();
  await until(async () => (await outagesOf(app.url)).open === null);
  expect((await outagesOf(app.url)).last24Hours).toMatchObject([
    { id: open?.id, startedAt, pausedAt: open?.pausedAt, waited: 5 },
  ]);
}, 25_000);

test("an event that got Stuck before the app failed is not the start of the outage", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, addPoster, events, routesTo, outagesOf } = await sendTo([
    app.url,
  ]);
  const postFromShopify = await addPoster("shopify");
  // Without a second try, an event is Stuck after one failure.
  await runWorker({ secondsBetweenTries: [], secondsBetweenChecks: 600 });
  const lastDelivery = async () => (await events()).at(-1)?.deliveries[0];
  await postFromShopify("bad");
  await until(async () => (await lastDelivery())?.state === "stuck");
  await post("1");
  await until(async () => (await lastDelivery())?.state === "stuck");
  expect(await routesTo(app.url)).toMatchObject([
    { failuresInARow: 1 },
    { failuresInARow: 1 },
  ]);
  const startedAt = (await lastDelivery())?.tries[0]?.startedAt;

  for (const body of ["2", "3"]) await post(body);
  await until(async () => (await outagesOf(app.url)).open !== null);
  expect((await outagesOf(app.url)).open?.startedAt).toEqual(startedAt);
}, 20_000);

test("events that go out between two steps of the catch-up are counted too", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, finished, routeTo, outagesOf } = await sendTo([app.url]);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 3,
    deliveriesPerCatchUpStep: 2,
  });
  await post("1");
  await until(async () => (await routeTo(app.url)).state === "paused");
  for (const body of ["2", "3", "4"]) await post(body);
  await until(async () => (await outagesOf(app.url)).open?.waited === 4);
  let late = 0;
  await withGate(RESUME_STOPS, async (shut, open) => {
    await shut();
    app.switch = "working";
    late = await postWhilePauseEnds(post);
    await open();
    await finished();
    await until(async () => (await outagesOf(app.url)).open === null);
  });
  expect((await outagesOf(app.url)).last24Hours).toMatchObject([
    { waited: 4 + late, delivered: 4 + late },
  ]);
}, 25_000);

test("events that went out between two steps are counted when the route is paused again before the next step", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, finished, routeTo, outagesOf } = await sendTo([app.url]);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 3,
    deliveriesPerCatchUpStep: 2,
  });
  await post("1");
  await until(async () => (await routeTo(app.url)).state === "paused");
  for (const body of ["2", "3", "4"]) await post(body);
  await until(async () => (await outagesOf(app.url)).open?.waited === 4);
  let late = 0;
  // The next step would come an hour later, so only the second pause can end this catch-up.
  await pool.query(`
    create function come_later() returns trigger language plpgsql as $$ begin new.start_after = now() + interval '1 hour'; return new; end $$;
    create trigger come_later before insert on pgboss.job for each row
      when (new.data ? 'catchUpAfter') execute function come_later()`);
  try {
    await withGate(RESUME_STOPS, async (shut, open) => {
      await shut();
      let checks = 0;
      app.answer = ({ body }) => ({
        status: body.toString() === "late" || (checks += 1) === 1 ? 200 : 500,
      });
      late = await postWhilePauseEnds(post);
      await open();
      await until(
        () =>
          app.requests.filter(({ body }) => body.toString() === "late")
            .length >= 2,
      );
      await until(async () => (await routeTo(app.url)).state === "paused");
    });
  } finally {
    await pool.query("drop function come_later cascade");
  }
  app.answer = undefined;
  app.switch = "working";
  await finished();
  await until(async () => (await outagesOf(app.url)).open === null);
  expect((await outagesOf(app.url)).last24Hours).toMatchObject([
    { waited: 4 + late, delivered: 4 + late },
  ]);
}, 30_000);

test("an event that fails for its own reason while the app answers others is not the start of any outage", async () => {
  const app = apps.add();
  let isDown = false;
  app.answer = ({ body }) => ({
    status: isDown || body.toString() === "bad" ? 500 : 200,
  });
  const { post, addPoster, events, routesTo, outagesOf } = await sendTo([
    app.url,
  ]);
  const postFromShopify = await addPoster("shopify");
  await runWorker({
    secondsBetweenTries: [1, 600, 1, 1],
    secondsBetweenChecks: 1,
  });
  await post("bad");
  await until(async () => (await routesTo(app.url))[0]?.failuresInARow === 2);
  await postFromShopify("good");
  await until(
    async () => (await events()).at(-1)?.deliveries[0]?.state === "delivered",
  );

  for (const first of [2, 4]) {
    isDown = true;
    await postFromShopify();
    await until(async () => (await routesTo(app.url))[1]?.failuresInARow === 2);
    await postFromShopify();
    await until(async () => (await outagesOf(app.url)).open !== null);
    expect((await routesTo(app.url))[0]).toMatchObject({
      state: "sending",
      failuresInARow: 2,
    });
    const startedAt = (await events())[first]?.deliveries[0]?.tries[0]
      ?.startedAt;
    expect((await outagesOf(app.url)).open).toMatchObject({ startedAt });
    isDown = false;
    await until(async () => (await outagesOf(app.url)).open === null);
  }
}, 30_000);

test("the app worked when it took an event, also when that event is re-sent before the outage", async () => {
  const app = apps.add();
  let isDown = false;
  app.answer = ({ body }) => ({
    status: isDown || body.toString() === "bad" ? 500 : 200,
  });
  const { accountId, post, addPoster, events, routesTo, outagesOf } =
    await sendTo([app.url]);
  const postFromShopify = await addPoster("shopify");
  await runWorker({
    secondsBetweenTries: [600, 1, 1, 1],
    secondsBetweenChecks: 1,
    failuresInARowBeforePause: 2,
  });
  await post("bad");
  await until(async () => (await routesTo(app.url))[0]?.failuresInARow === 1);
  await postFromShopify("good");
  const good = async () => (await events())[1]?.deliveries[0];
  await until(async () => (await good())?.state === "delivered");

  isDown = true;
  await resendDeliveries(prisma, queue, accountId, [(await good())?.id ?? ""]);
  await until(async () => (await routesTo(app.url))[1]?.failuresInARow === 1);
  await postFromShopify();
  await until(async () => (await outagesOf(app.url)).open !== null);
  expect((await outagesOf(app.url)).open?.startedAt).toEqual(
    (await good())?.tries[1]?.startedAt,
  );
}, 20_000);

test("an event that got Stuck before the app failed is not the start of the outage when it is re-sent either", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { accountId, post, addPoster, events, routesTo, outagesOf } =
    await sendTo([app.url]);
  const postFromShopify = await addPoster("shopify");
  await runWorker({
    secondsBetweenTries: [0, 0, 0, 0],
    secondsBetweenChecks: 600,
    failuresInARowBeforePause: 6,
  });
  await post("bad");
  const bad = async () => (await events())[0]?.deliveries[0];
  await until(async () => (await bad())?.state === "stuck");
  app.answer = ({ body }) =>
    body.toString() === "bad" ? { status: 200, afterMs: 5_000 } : undefined;
  await resendDeliveries(prisma, queue, accountId, [(await bad())?.id ?? ""]);
  await until(() => app.open === 1);
  for (const body of ["1", "2"]) await postFromShopify(body);
  await until(async () => (await outagesOf(app.url)).open !== null);
  expect((await bad())?.state).toBe("waiting");
  expect((await routesTo(app.url))[0]).toMatchObject({ failuresInARow: 5 });
  expect((await outagesOf(app.url)).open?.startedAt).toEqual(
    (await events())[1]?.deliveries[0]?.tries[0]?.startedAt,
  );
}, 20_000);

test("an outage starts after the one before it ended, also when its route was failing before that", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, addPoster, events, routesTo, outagesOf } = await sendTo([
    app.url,
  ]);
  const postFromShopify = await addPoster("shopify");
  await runWorker({
    secondsBetweenTries: [1, 600, 1, 1],
    secondsBetweenChecks: 1,
  });
  await post("1");
  await until(async () => (await routesTo(app.url))[0]?.failuresInARow === 2);
  for (const body of ["2", "3", "4"]) await postFromShopify(body);
  await until(async () => (await outagesOf(app.url)).open !== null);
  app.switch = "working";
  await until(async () => (await outagesOf(app.url)).open === null);

  // The third failure in a row of Stripe's route. The first two were in the outage that is over.
  app.switch = "failing";
  await post("5");
  await until(async () => (await outagesOf(app.url)).open !== null);
  const [second, first] = (await outagesOf(app.url)).last24Hours;
  const tries = (await events()).map(
    ({ deliveries }) => deliveries[0]?.tries[0]?.startedAt,
  );
  expect(first?.startedAt).toEqual(tries[0]);
  expect(second?.startedAt).toEqual(tries[4]);
  expect(second?.startedAt.getTime()).toBeGreaterThanOrEqual(
    first?.endedAt?.getTime() ?? Infinity,
  );
}, 25_000);

test("an outage starts at the failure that opens it when the app worked since the last one, also when the app takes another event while that try is under way", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, addPoster, events, routesTo, outagesOf } = await sendTo([
    app.url,
  ]);
  const postFromShopify = await addPoster("shopify");
  await runWorker({
    secondsBetweenTries: [1, 600, 1, 1],
    secondsBetweenChecks: 1,
  });
  await post("1");
  await until(async () => (await routesTo(app.url))[0]?.failuresInARow === 2);
  for (const body of ["2", "3", "4"]) await postFromShopify(body);
  await until(async () => (await outagesOf(app.url)).open !== null);
  app.switch = "working";
  await until(async () => (await outagesOf(app.url)).open === null);

  app.answer = ({ body }) => ({
    status: body.toString() === "refused" ? 500 : 200,
  });
  // The third failure in a row of Stripe's route is saved only after the app took an event from Shopify.
  await withGate(
    `create trigger wait_at_gate before update on "Try" for each row
      when (new.outcome = 'failure') execute function wait_at_gate();`,
    async (shut, open) => {
      await shut();
      await post("refused");
      await until(async () => (await waitingForALock()) > 0);
      await postFromShopify("good");
      await until(
        async () =>
          (await events()).at(-1)?.deliveries[0]?.state === "delivered",
      );
      await open();
      await until(async () => (await outagesOf(app.url)).open !== null);
    },
  );
  const startedAt = (await events())[4]?.deliveries[0]?.tries[0]?.startedAt;
  expect((await outagesOf(app.url)).open?.startedAt).toEqual(startedAt);
}, 25_000);

test("an outage starts at its route's first failure since the last one, also when that event is Stuck by now", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, addPoster, events, routesTo, outagesOf } = await sendTo([
    app.url,
  ]);
  const postFromShopify = await addPoster("shopify");
  // Without a second try, an event is Stuck after one failure.
  await runWorker({ secondsBetweenTries: [], secondsBetweenChecks: 1 });
  const lastDelivery = async () => (await events()).at(-1)?.deliveries[0];
  await post("1");
  await until(async () => (await lastDelivery())?.state === "stuck");
  for (const body of ["2", "3", "4"]) await postFromShopify(body);
  await until(async () => (await outagesOf(app.url)).open !== null);
  app.switch = "working";
  await until(async () => (await outagesOf(app.url)).open === null);
  expect((await routesTo(app.url))[0]?.failuresInARow).toBe(1);

  app.switch = "failing";
  await post("5");
  await until(async () => (await lastDelivery())?.state === "stuck");
  const startedAt = (await lastDelivery())?.tries[0]?.startedAt;
  await post("6");
  await until(async () => (await outagesOf(app.url)).open !== null);
  expect((await outagesOf(app.url)).open?.startedAt).toEqual(startedAt);
}, 20_000);

test("an outage whose only failure since the last one was already under way when that one ended starts at that end", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, addPoster, routesTo, outagesOf } = await sendTo([app.url]);
  const postFromShopify = await addPoster("shopify");
  await runWorker({
    secondsBetweenTries: [1, 600, 1, 1],
    secondsBetweenChecks: 1,
  });
  await post("1");
  await until(async () => (await routesTo(app.url))[0]?.failuresInARow === 2);
  for (const body of ["2", "3", "4"]) await postFromShopify(body);
  await until(async () => (await routesTo(app.url))[1]?.state === "paused");

  // The third failure in a row of Stripe's route is saved only after the outage is over.
  await withGate(
    `create trigger wait_at_gate before update on "Try" for each row
      when (new.outcome = 'failure' and new.kind = 'normal') execute function wait_at_gate();`,
    async (shut, open) => {
      await shut();
      await post("5");
      await until(async () => (await waitingForALock()) > 0);
      app.switch = "working";
      await until(async () => (await outagesOf(app.url)).open === null);
      app.switch = "failing";
      await open();
      await until(async () => (await outagesOf(app.url)).open !== null);
    },
  );
  const [second, first] = (await outagesOf(app.url)).last24Hours;
  expect(second?.startedAt).toEqual(first?.endedAt);
}, 25_000);

test("two routes paused at the same moment, and their last deliveries finished at the same moment, are one outage that ends", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, addPoster, routesTo, finished, outagesOf } = await sendTo([
    app.url,
  ]);
  const postFromShopify = await addPoster("shopify");
  const running = await runWorker({
    secondsBetweenTries: [1, 4, 1, 1],
    secondsBetweenChecks: 3,
  });
  // All requests from now on are answered at one moment, 7 seconds after the first of them.
  const answerTogether = (status: number) => {
    let answerAt: number | undefined;
    app.answer = ({ at }) => {
      answerAt ??= at + 7_000;
      return { status, afterMs: Math.max(0, answerAt - at) };
    };
  };
  const bothAtGate = () =>
    until(async () => (await waitingForALock()) === 2, 14_000);
  // Every save that pauses a route or delivers an event stops right before its commit until the gate is open.
  await withGate(
    `create constraint trigger wait_at_gate after update on "Route" deferrable initially deferred for each row
      when (new.state = 'paused' and old.state <> 'paused') execute function wait_at_gate();
    create constraint trigger wait_at_gate after update on "Delivery" deferrable initially deferred for each row
      when (new.state = 'delivered') execute function wait_at_gate();`,
    async (shut, open) => {
      await shut();
      await Promise.all([post("1"), postFromShopify("2")]);
      await until(async () =>
        (await routesTo(app.url)).every(
          ({ failuresInARow }) => failuresInARow === 2,
        ),
      );
      answerTogether(500);
      await bothAtGate();
      await open();
      await until(async () =>
        (await routesTo(app.url)).every(({ state }) => state === "paused"),
      );
      expect((await outagesOf(app.url)).last24Hours).toMatchObject([
        { endedAt: null, waited: 2 },
      ]);

      await shut();
      answerTogether(200);
      await bothAtGate();
      await open();
      await finished();
      await until(async () => (await outagesOf(app.url)).open === null);
    },
  );
  expect((await outagesOf(app.url)).last24Hours).toMatchObject([
    { waited: 2, delivered: 2 },
  ]);
  expect(running.errors()).toBe("");
}, 45_000);

test("the database refuses a second open outage for the same app", async () => {
  const app = apps.add();
  await sendTo([app.url]);
  const { id: appId } = await prisma.app.findFirstOrThrow({
    where: { url: app.url },
  });
  const open = { appId, startedAt: new Date(), pausedAt: new Date() };
  await prisma.outage.create({ data: { ...open, endedAt: new Date() } });
  const { id } = await prisma.outage.create({ data: open });
  await expect(prisma.outage.create({ data: open })).rejects.toThrow(
    "Unique constraint failed",
  );
  await prisma.outage.update({ where: { id }, data: { endedAt: new Date() } });
});

test("an event that gets Stuck during the catch-up keeps the outage open until then, and lets it end", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, events, finished, routeTo, outagesOf } = await sendTo([
    app.url,
  ]);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
  });
  await post("1");
  await until(async () => (await routeTo(app.url)).state === "paused");
  for (const body of ["bad", "3", "4"]) await post(body);
  app.answer = ({ body }) => ({
    status: body.toString() === "bad" ? 500 : 200,
  });
  await until(async () => (await outagesOf(app.url)).open?.delivered === 3);
  expect((await routeTo(app.url)).state).toBe("sending");
  expect((await outagesOf(app.url)).open).toMatchObject({
    endedAt: null,
    waiting: 1,
  });
  // A success between its failures keeps the route from being paused again.
  while ((await events())[1]?.deliveries[0]?.state === "waiting") {
    await post("good");
    await sleep(200);
  }
  await finished();
  await until(async () => (await outagesOf(app.url)).open === null);

  const stuck = (await events())[1]?.deliveries[0];
  expect(stuck?.state).toBe("stuck");
  const { last24Hours } = await outagesOf(app.url);
  expect(last24Hours).toMatchObject([
    { waited: 4, waiting: 0, delivered: 3, stuck: 1 },
  ]);
  expect(last24Hours[0]?.endedAt?.getTime()).toBeGreaterThanOrEqual(
    stuck?.finishedAt?.getTime() ?? Infinity,
  );
}, 25_000);

test("a route that is paused again during the catch-up stays in the same outage", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, finished, routeTo, outagesOf } = await sendTo([app.url]);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
    openTriesPerApp: 1,
  });
  await post("1");
  await until(async () => (await routeTo(app.url)).state === "paused");
  const { open } = await outagesOf(app.url);
  for (let number = 2; number <= 8; number += 1) await post(String(number));
  let answered = 0;
  app.answer = () => ({ status: (answered += 1) <= 3 ? 200 : 500 });
  await until(async () => (await routeTo(app.url)).pauseNumber === 2);
  expect(await outagesOf(app.url)).toMatchObject({
    open: { ...pick(open), waited: 8, delivered: 3, waiting: 5 },
    last24Hours: [{ id: open?.id }],
  });

  app.answer = undefined;
  app.switch = "working";
  await finished();
  await until(async () => (await outagesOf(app.url)).open === null);
  expect((await outagesOf(app.url)).last24Hours).toMatchObject([
    { ...pick(open), waited: 8, delivered: 8 },
  ]);
}, 25_000);

const pick = (
  outage: { id: string; startedAt: Date; pausedAt: Date } | null,
) => ({
  id: outage?.id,
  startedAt: outage?.startedAt,
  pausedAt: outage?.pausedAt,
});

test("turning a sender off for a failing app, which makes its waiting events Not sent, ends the outage", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { accountId, post, routeTo, outagesOf } = await sendTo([app.url]);
  const running = await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 600,
  });
  await post("1");
  await until(async () => (await routeTo(app.url)).state === "paused");
  await post("2");
  await until(async () => (await outagesOf(app.url)).open?.waited === 2);
  await running.stop();

  const { appId, senderId } = await routeTo(app.url);
  await turnRouteOff(prisma, queue, accountId, appId, senderId);
  expect(await outagesOf(app.url)).toMatchObject({
    open: null,
    last24Hours: [{ waited: 2, waiting: 0, delivered: 0, stuck: 0 }],
  });
});

test("an outage stays open while its route is in it, also when none of its events waits any more", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { accountId, post, routeTo, outagesOf } = await sendTo([app.url]);
  const running = await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 600,
  });
  await post("1");
  await until(async () => (await routeTo(app.url)).state === "paused");
  await post("2");
  await until(async () => (await outagesOf(app.url)).open?.waited === 2);
  await running.stop();
  const { id: routeId, appId, senderId, outageId } = await routeTo(app.url);

  for (const { id } of await prisma.delivery.findMany({ where: { routeId } })) {
    expect((await outagesOf(app.url)).open).not.toBeNull();
    await prisma.$transaction(async (tx) => {
      await tx.delivery.update({
        where: { id },
        data: { state: "not_sent", finishedAt: new Date(), jobId: null },
      });
      await endOutageIfOver(tx, outageId);
    });
  }
  expect((await outagesOf(app.url)).open).toMatchObject({ waiting: 0 });
  await turnRouteOff(prisma, queue, accountId, appId, senderId);
  expect(await outagesOf(app.url)).toMatchObject({
    open: null,
    last24Hours: [{ waited: 2, waiting: 0, delivered: 0, stuck: 0 }],
  });
});

test("a pause the owner made by hand opens no outage", async () => {
  const app = apps.add();
  const { accountId, post, onlyDelivery, routeTo, outagesOf } = await sendTo([
    app.url,
  ]);
  const { appId } = await routeTo(app.url);
  await pauseApp(prisma, queue, accountId, appId);
  await runWorker();
  await post();
  await until(async () => (await onlyDelivery()).delivery.jobId === null);
  expect(await outagesOf(app.url)).toEqual({ open: null, last24Hours: [] });
});

test("two apps that fail at once have two outages, and each counts only its own deliveries", async () => {
  const [orders, analytics] = [apps.add(), apps.add()];
  orders.switch = "failing";
  const { post, finished, outagesOf } = await sendTo([
    orders.url,
    analytics.url,
  ]);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
  });
  await post("1");
  await until(async () => (await outagesOf(orders.url)).open !== null);
  // The second app fails while the outage of the first is there to be mistaken for its own.
  analytics.switch = "failing";
  await post("2");
  await until(async () => (await outagesOf(analytics.url)).open !== null);
  await until(async () => (await outagesOf(orders.url)).open?.waited === 2);
  orders.switch = "working";
  await until(async () => (await outagesOf(orders.url)).open === null);
  for (const body of ["3", "4"]) await post(body);
  await until(async () => (await outagesOf(analytics.url)).open?.waited === 3);
  analytics.switch = "working";
  await finished();
  await until(async () => (await outagesOf(analytics.url)).open === null);

  const [ofOrders, ofAnalytics] = [
    (await outagesOf(orders.url)).last24Hours,
    (await outagesOf(analytics.url)).last24Hours,
  ];
  expect(ofOrders).toMatchObject([{ waited: 2, delivered: 2 }]);
  expect(ofAnalytics).toMatchObject([{ waited: 3, delivered: 3 }]);
  expect(ofOrders[0]?.id).not.toBe(ofAnalytics[0]?.id);
}, 20_000);

test("the count of customers says how many the events that waited belong to, and when it cannot know", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, addPoster, routesTo, finished, outagesOf } = await sendTo([
    app.url,
  ]);
  const postFromShopify = await addPoster("shopify");
  const postFromGitHub = await addPoster("github");
  const postFromOther = await addPoster("other");
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 2,
  });
  const order = (email: string) => JSON.stringify({ email });
  const customers = async () => (await outagesOf(app.url)).open?.customers;

  // GitHub's events say nothing about customers, also when an email is in them.
  await postFromGitHub(order("arjun@shop.in"));
  await until(async () => (await outagesOf(app.url)).open?.waited === 1);
  expect(await customers()).toEqual({
    known: 0,
    eventsWithNoEmail: 0,
    sentence: "1 event waited.",
  });

  for (let sent = 0; sent < 19; sent += 1)
    await post(payment(`customer${String(sent)}@example.com`));
  // The same customers again, one of them written in another way.
  for (let sent = 0; sent < 10; sent += 1)
    await postFromShopify(order(`Customer${String(sent)}@example.com`));
  await postFromGitHub("{}");
  await until(async () =>
    (await routesTo(app.url))
      .slice(0, 3)
      .every(({ state }) => state === "paused"),
  );
  await until(async () => (await outagesOf(app.url)).open?.waited === 31);
  expect(await customers()).toEqual({
    known: 19,
    eventsWithNoEmail: 0,
    sentence: "31 events waited. They belong to 19 customers.",
  });

  await post(payment());
  await until(async () => (await outagesOf(app.url)).open?.waited === 32);
  expect((await customers())?.sentence).toBe(
    "32 events waited. They belong to at least 19 customers. 1 event has no email, so we can't tell whose it is.",
  );
  // An email in an event from a sender of the kind Other is not read.
  await postFromOther(order("asha@shop.in"));
  await until(async () => (await outagesOf(app.url)).open?.waited === 33);
  expect(await customers()).toEqual({
    known: 19,
    eventsWithNoEmail: 2,
    sentence:
      "33 events waited. They belong to at least 19 customers. 2 events have no email, so we can't tell whose they are.",
  });

  app.switch = "working";
  await finished();
  await until(async () => (await outagesOf(app.url)).open === null);
  expect((await outagesOf(app.url)).last24Hours).toMatchObject([
    { waited: 33, delivered: 33, customers: { known: 19 } },
  ]);
}, 25_000);

test("the steps of an outage tell in time order when we paused, what each check got back and when it was over", async () => {
  const app = apps.add();
  app.answer = () => ({ status: 503, body: "Back soon" });
  const { post, addPoster, events, finished, outagesOf, accountId } =
    await sendTo([app.url]);
  const postFromShopify = await addPoster("shopify");
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 4,
    replyWaitSeconds: 0.5,
  });
  await post(payment("asha@shop.in"));
  await until(async () => (await outagesOf(app.url)).open !== null);
  await postFromShopify();
  await until(async () => (await outagesOf(app.url)).open?.steps.length === 3);
  expect((await outagesOf(app.url)).open?.lastReply).toMatchObject({
    replyCode: 503,
    replyText: "Back soon",
  });
  // The first check gets no answer in time. The next ones come 2 seconds later or more.
  app.answer = () => ({ status: 200, afterMs: 10_000 });
  await until(async () => (await outagesOf(app.url)).open?.steps.length === 4);
  app.answer = undefined;
  await finished();
  await until(async () => (await outagesOf(app.url)).open === null);

  const [{ id } = { id: "" }] = (await outagesOf(app.url)).last24Hours;
  const outage = await findOutage(prisma, accountId, id);
  expect(outage?.steps.map(({ text }) => text)).toEqual([
    "First failed try. Orders app replied: 503 Service Unavailable.",
    "3 failed tries in a row. We paused Stripe → Orders app and started holding its events.",
    "3 failed tries in a row. We paused Shopify → Orders app and started holding its events.",
    "We tried Stripe → Orders app again, and it failed: no answer within 0.5 seconds.",
    "We tried Shopify → Orders app again. The app's reply: 200 OK. The events we held started going out.",
    "We tried Stripe → Orders app again. The app's reply: 200 OK. The events we held started going out.",
    "All 2 waiting events delivered.",
  ]);
  const times = outage?.steps.map(({ at }) => at.getTime()) ?? [];
  expect(times).toEqual(times.toSorted((one, other) => one - other));
  const finishes = (await events()).map(({ deliveries: [one] }) =>
    one?.tries.slice(2).map(({ finishedAt }) => finishedAt),
  );
  expect(outage?.steps[0]?.at).toEqual(outage?.startedAt);
  expect(outage?.steps.slice(1, -1).map(({ at }) => at)).toEqual([
    finishes[0]?.[0],
    finishes[1]?.[0],
    finishes[0]?.[1],
    finishes[1]?.[1],
    finishes[0]?.[2],
  ]);
  expect(outage?.steps.at(-1)?.at).toEqual(outage?.endedAt);
  // What the app answered while it failed, not the answer that ended it.
  expect(outage?.lastReply?.reason).toBe("no answer within 0.5 seconds");
  expect(outage?.events).toMatchObject([
    {
      customerEmail: "asha@shop.in",
      sender: { name: "Stripe" },
      delivery: { state: "delivered" },
    },
    {
      customerEmail: null,
      sender: { name: "Shopify" },
      delivery: { state: "delivered" },
    },
  ]);
}, 25_000);

test("a check that was lost with our worker is a step as well", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { post, finished, outagesOf } = await sendTo([app.url]);
  const rules = {
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
  };
  const first = await runWorker(rules);
  await post();
  await until(async () => (await outagesOf(app.url)).open !== null);
  app.answer = () => ({ status: 200, afterMs: 60_000 });
  await until(() => app.open === 1);
  await first.kill();
  app.answer = undefined;
  app.switch = "working";
  await runWorker(rules);
  await finished(30_000);
  await until(async () => (await outagesOf(app.url)).open === null);

  const [outage] = (await outagesOf(app.url)).last24Hours;
  expect(outage?.steps.map(({ text }) => text)).toContain(
    "Another try of Stripe → Orders app. No reply recorded. Our worker restarted.",
  );
}, 45_000);

test("the outages of an app are the open one and those of the last 24 hours, and another account sees none of them", async () => {
  const app = apps.add();
  const { post, outagesOf, accountId } = await sendTo([app.url]);
  const stranger = await sendTo([]);
  await runWorker({
    secondsBetweenTries: [1, 1, 1, 1],
    secondsBetweenChecks: 1,
  });
  for (const body of ["1", "2"]) {
    app.switch = "failing";
    await post(body);
    await until(async () => (await outagesOf(app.url)).open !== null);
    app.switch = "working";
    await until(async () => (await outagesOf(app.url)).open === null);
  }
  const [second, first] = (await outagesOf(app.url)).last24Hours;
  if (!second?.endedAt || !first?.endedAt) throw new Error("not two outages");
  expect(second.startedAt.getTime()).toBeGreaterThan(first.endedAt.getTime());

  const listedADayAfter = async (at: Date) => {
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(at.getTime() + 24 * 3_600_000 + 1);
    try {
      return (await outagesOf(app.url)).last24Hours.map(({ id }) => id);
    } finally {
      clock.mockRestore();
    }
  };
  expect(await listedADayAfter(first.startedAt)).toEqual([second.id, first.id]);
  expect(await listedADayAfter(first.endedAt)).toEqual([second.id]);
  expect(await listedADayAfter(second.endedAt)).toEqual([]);

  expect((await findOutage(prisma, accountId, first.id))?.id).toBe(first.id);
  expect(await findOutage(prisma, stranger.accountId, first.id)).toBeNull();
  expect(await findOutages(prisma, stranger.accountId)).toEqual([]);
}, 20_000);
