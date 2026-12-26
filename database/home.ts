import { findApp } from "./app.ts";
import { findEvents, matching } from "./events.ts";
import type { Outage, Prisma, PrismaClient } from "./generated/client.ts";
import {
  countCustomersOfEnded,
  countStillStuck,
  customersInWords,
  findOutages,
  findLastFailures,
  tellReply,
  tellSince,
} from "./outage.ts";
import { findCodeLine } from "./merge.ts";
import { findNextMessage } from "./outage-message.ts";
import { tellPace } from "./route.ts";
import { rules } from "./rules.ts";
import {
  atClock,
  clock,
  count,
  failingWord,
  fromTo,
  howLong,
  isRateLimit,
  replyInWords,
} from "./words.ts";

const DAY_MS = 86_400_000;
const STUCK_EVENTS_SHOWN = 5;
const STUCK = { state: "stuck" } as const;

type Row = Awaited<ReturnType<typeof findStates>>[number];
const is =
  <Kind extends Row["kind"]>(kind: Kind) =>
  (row: Row): row is Extract<Row, { kind: Kind }> =>
    row.kind === kind;

/** Whether anything needs the owner, in one sentence, with one row per thing that does, goes on now or is over. */
export async function findHome(
  prisma: PrismaClient,
  accountId: string,
  timeZone: string | null,
) {
  const apps = await prisma.app.findMany({
    where: { accountId },
    orderBy: { id: "asc" },
    include: {
      account: true,
      routes: { include: { sender: { select: { name: true } } } },
    },
  });
  if (apps.length === 0)
    return {
      sentence: "No apps yet.",
      under: "Events are saved, and sent on from when you add an app.",
      needsYou: [],
      happeningNow: [],
      handled: [],
    };
  const [stuck, stuckEvents, states, outages] = await Promise.all([
    findStuck(prisma, accountId, apps),
    // One that is stuck on its way to two apps is one event.
    prisma.event.count({ where: matching(accountId, STUCK) }),
    findStates(prisma, apps, timeZone),
    findOutages(prisma, accountId),
  ]);
  const stillStuck = await countStillStuck(
    prisma,
    outages.filter(({ stuck }) => stuck > 0).map(({ id }) => id),
  );
  /** The record of an outage stays, so this tells whether its Stuck events still need her. */
  const stillStuckIn = (outageId: string) =>
    stillStuck.find((one) => one.outageId === outageId)?.events ?? 0;
  const handled = await findHandled(
    prisma,
    apps,
    outages,
    stillStuckIn,
    timeZone,
  );
  const paused = states.filter(is("paused"));
  const stopped = states.filter(is("stopped"));
  const failing = states.filter(is("failing"));
  const resumed = outages.flatMap((outage) => {
    const { app, pausesEndedAt, recoveredAt, endedAt, isRateLimited } = outage;
    const isShown = states.some((row) => row.app.id === app.id);
    if (endedAt || !pausesEndedAt || isShown) return [];
    const { id: outageId, waited, delivered, stuck, waiting } = outage;
    return [
      {
        kind: recoveredAt
          ? ("sending_again" as const)
          : ("trying_again" as const),
        status: "Sending again" as const,
        isRateLimited,
        app,
        title: app.name,
        facts: [
          recoveredAt
            ? `Answers again since ${clock(recoveredAt, timeZone)}. We are sending what waited.`
            : `Since ${clock(pausesEndedAt, timeZone)} we are sending again what waited. We don't know yet if the app works.`,
        ],
        outageId,
        waited,
        delivered,
        stuck,
        stillStuck: stillStuckIn(outageId),
        waiting,
      },
    ];
  });
  const needsYou = [...stuck, ...paused, ...stopped];
  const happeningNow = [...failing, ...resumed];

  const [things, thing] =
    needsYou.length === stuck.length
      ? [stuckEvents, "event"]
      : [needsYou.length, "thing"];
  const areFailing = tellApps(failing, [
    `is ${failingWordOf(failing)}`,
    `are ${failingWordOf(failing)}`,
  ]);
  const sentence =
    things > 0
      ? `${count(things, thing)} ${things === 1 ? "needs" : "need"} you.`
      : areFailing || "Nothing needs you.";

  const tryingAgain = resumed.filter(({ kind }) => kind === "trying_again");
  const failures = handled.reduce((sum, row) => sum + row.outages.length, 0);
  const isOne = failures === 1;
  const became = handled.every(({ isWithoutYou }) => isWithoutYou)
    ? `${isOne ? "was" : "were"} handled without you`
    : `${isOne ? "is" : "are"} over`;
  const under =
    [
      things === 0 && areFailing
        ? "You don't need to do anything yet."
        : areFailing,
      tellApps(tryingAgain, [
        `was ${failingWordOf(tryingAgain)}, and we are trying it again`,
        `were ${failingWordOf(tryingAgain)}, and we are trying them again`,
      ]),
      tellApps(
        resumed.filter(({ kind }) => kind === "sending_again"),
        [
          "answers again, and we are sending what waited",
          "answer again, and we are sending what waited",
        ],
      ),
      failures > 0 &&
        `${isOne ? "One failure" : count(failures, "failure")} in the last 24 hours ${became}.`,
    ]
      .filter(Boolean)
      .join(" ") ||
    (things > 0
      ? "Nothing else happened in the last 24 hours."
      : `${await tellLastDay(prisma, accountId)} No app failed.`);
  return { sentence, under, needsYou, happeningNow, handled };
}

/** What Home's big sentence says, in fewer words and with a light read, for the top of every other page. */
export async function findStatusLine(prisma: PrismaClient, accountId: string) {
  const [apps, stuck, events] = await Promise.all([
    prisma.app.findMany({
      where: { accountId },
      orderBy: { id: "asc" },
      include: {
        routes: {
          where: { isOn: true },
          include: { sender: { select: { name: true } } },
        },
      },
    }),
    prisma.event.count({ where: matching(accountId, STUCK) }),
    prisma.event.count({
      where: { accountId, receivedAt: { gte: new Date(Date.now() - DAY_MS) } },
    }),
  ]);
  if (apps.length === 0)
    return { tone: "warn" as const, text: "No apps yet", events };
  const paused = apps.filter(({ pausedByOwnerAt }) => pausedByOwnerAt);
  const failures = await findLastFailures(
    prisma,
    apps.flatMap(({ routes }) =>
      routes.flatMap(({ state, outageId }) =>
        state === "paused" && outageId ? [outageId] : [],
      ),
    ),
  );
  const down = apps.flatMap(({ name, pausedByOwnerAt, routes }) => {
    const held = routes.filter(({ state }) => state === "paused");
    if (pausedByOwnerAt || held.length === 0) return [];
    const stopped = held.filter(({ checkingStoppedAt }) => checkingStoppedAt);
    const isWhole = stopped.length === routes.length;
    const isRateLimited = held.some(
      ({ outageId }) => outageId && isRateLimit(failures.get(outageId)),
    );
    return [{ app: { name }, stopped, isWhole, isRateLimited }];
  });
  const needs = [
    ...(stuck > 0 ? [count(stuck, "stuck event")] : []),
    ...paused.map(({ name }) => `${name} paused by you`),
    ...down.flatMap(({ app, stopped, isWhole, isRateLimited }) => {
      if (stopped.length === 0) return [];
      return isWhole
        ? `${app.name} has failed and we stopped trying`
        : `${app.name} is ${failingWord(isRateLimited)} and we stopped trying ${tellSenders(stopped)}`;
    }),
  ];
  if (needs.length > 0)
    return { tone: "trouble" as const, text: needs.join(", "), events };
  const areFailing = tellApps(down, [
    `is ${failingWordOf(down)}`,
    `are ${failingWordOf(down)}`,
  ]);
  if (areFailing)
    return {
      tone: "warn" as const,
      text: `${areFailing} Nothing needs you yet`,
      events,
    };
  return { tone: "good" as const, text: "Nothing needs you", events };
}

/** "Stripe" or "Stripe and GitHub" */
export const tellSenders = (routes: { sender: { name: string } }[]) =>
  new Intl.ListFormat("en-GB").format(routes.map(({ sender }) => sender.name));

/** A 429 is a failure too, so one that fails in another way makes all of them failing. */
const failingWordOf = (rows: { isRateLimited: boolean }[]) =>
  failingWord(rows.every(({ isRateLimited }) => isRateLimited));

/** "Orders app is failing." or "2 apps are failing." */
function tellApps(
  rows: { app: { name: string } }[],
  [ofOne, ofMany]: [string, string],
) {
  const [first] = rows;
  if (!first) return "";
  return rows.length === 1
    ? `${first.app.name} ${ofOne}.`
    : `${count(rows.length, "app")} ${ofMany}.`;
}

/** One row for each app that had outages which are over, however many it had. */
async function findHandled(
  prisma: PrismaClient,
  apps: App[],
  outages: Awaited<ReturnType<typeof findOutages>>,
  stillStuckIn: (outageId: string) => number,
  timeZone: string | null,
) {
  const ended = outages.filter(({ endedAt }) => endedAt).toReversed();
  const presses = await prisma.ownerRestart.findMany({
    where: {
      appId: { in: apps.map(({ id }) => id) },
      at: {
        gte: new Date(
          Math.min(
            Date.now(),
            ...ended.map(({ startedAt }) => startedAt.getTime()),
          ),
        ),
      },
    },
  });
  const hasPressed = ({ appId, startedAt, endedAt }: (typeof ended)[number]) =>
    presses.some(
      (press) =>
        press.appId === appId &&
        press.at >= startedAt &&
        endedAt &&
        press.at <= endedAt,
    );
  const rows = await Promise.all(
    apps.map(async ({ id, name }) => {
      const over = ended
        .filter(({ appId }) => appId === id)
        .map((outage) => ({
          ...outage,
          when: fromTo(outage.startedAt, outage.overAt ?? new Date(), timeZone),
          lasted: howLong(outage.lastedMs),
          stillStuck: stillStuckIn(outage.id),
        }));
      const [first] = over;
      const last = over.at(-1);
      if (!first || !last) return [];
      // An outage of days that ended today is one of the last 24 hours, but not all of its time is.
      const isLongAgo = first.startedAt.getTime() < Date.now() - DAY_MS;
      const sum = (number: "waited" | "delivered" | "stuck" | "stillStuck") =>
        over.reduce((total, outage) => total + outage[number], 0);
      const isOne = over.length === 1;
      const lastedMs = over.reduce((total, one) => total + one.lastedMs, 0);
      const customers = customersInWords(
        await countCustomersOfEnded(prisma, over),
      );
      return [
        {
          kind: "recovered" as const,
          app: { id, name },
          // One of its senders never got through again when its owner turned that one off.
          status: last.isAllAnswered
            ? ("Recovered" as const)
            : ("Ended" as const),
          /** She pressed neither Resume nor Try now, and turned no sender off. */
          isWithoutYou: over.every(
            (outage) => outage.isAllAnswered && !hasPressed(outage),
          ),
          title: isOne
            ? `${name} failed for ${last.lasted}`
            : `${name} failed ${count(over.length, "time")}${isLongAgo ? "" : " in the last 24 hours"}, for ${howLong(lastedMs)} in total.`,
          facts: [
            [isOne && last.when, customers].filter(Boolean).join(", "),
          ].filter(Boolean),
          waited: sum("waited"),
          delivered: sum("delivered"),
          stuck: sum("stuck"),
          stillStuck: sum("stillStuck"),
          /** Each of them, the oldest first. */
          outages: over.map(
            ({ id, when, lasted, waited, delivered, stuck, stillStuck }) => ({
              id,
              when,
              lasted,
              waited,
              delivered,
              stuck,
              stillStuck,
            }),
          ),
        },
      ];
    }),
  );
  return rows.flat();
}

type App = Prisma.AppGetPayload<{
  include: {
    account: true;
    routes: { include: { sender: { select: { name: true } } } };
  };
}>;

/** A row for each app that is Paused by its owner or Failing. */
async function findStates(
  prisma: PrismaClient,
  apps: App[],
  timeZone: string | null,
) {
  const rows = await Promise.all(
    apps.map(async (app) => {
      const isFailing = app.routes.some(
        ({ isOn, state }) => isOn && state === "paused",
      );
      if (!app.pausedByOwnerAt && !isFailing) return [];
      const found = await findApp(prisma, app.accountId, app.id);
      if (!found) return [];
      const { waiting, pausedByOwnerAt } = found;
      const row = { app: { id: app.id, name: app.name }, waiting };
      const { isRateLimited } = found;
      const [open] = found.outages;
      const outage = open && { ...open, isRateLimited };
      const on = found.routes.filter(({ isOn }) => isOn);
      const down = on.filter(({ state }) => state === "paused");
      if (pausedByOwnerAt)
        return [
          {
            ...row,
            kind: "paused" as const,
            title: app.name,
            facts: [
              `${tellWaiting(waiting)} You paused it ${atClock(pausedByOwnerAt, timeZone)}.`,
            ],
          },
          ...(outage && down.length > 0
            ? [
                {
                  ...row,
                  kind: "failing" as const,
                  isRateLimited,
                  isTried: false,
                  title: app.name,
                  facts: [
                    [
                      tellSince(outage, timeZone),
                      "You paused it, so we don't try it until you press Resume.",
                      await findNextMessage(prisma, outage, app, timeZone),
                    ]
                      .filter(Boolean)
                      .join(" "),
                    [tellSaved(waiting), tellLastReply(down)]
                      .filter(Boolean)
                      .join(" "),
                  ],
                  code: await findNewestMerge(prisma, app, outage),
                  outageId: outage.id,
                  isBeingTried: false,
                  lastReplyAt: "",
                },
              ]
            : []),
        ];

      // It answered between the two reads.
      if (found.state !== "failing" || !outage) return [];
      const stopped = down.filter((route) => route.checkingStoppedAt);
      const failing = down.filter((route) => !route.checkingStoppedAt);
      const code = await findNewestMerge(prisma, app, outage);
      const saved = countWaiting(stopped);
      const stoppedRows =
        stopped.length === 0
          ? []
          : [
              {
                ...row,
                kind: "stopped" as const,
                waiting: saved,
                title: `${app.name} has failed for ${howLong(Date.now() - outage.startedAt.getTime())}`,
                facts: [
                  `We have stopped trying${stopped.length < on.length ? ` ${tellSenders(stopped)}` : ""}. ${saved === 1 ? "1 event is" : `${saved === 0 ? "No events" : count(saved, "event")} are`} saved. Press Send all when the app is fixed.`,
                  tellLastReply(stopped),
                ].filter(Boolean),
                // Once for each app: the failing row has it when there is one.
                code: failing.length > 0 ? null : code,
                outageId: outage.id,
              },
            ];
      if (failing.length === 0) return stoppedRows;
      const held = stopped.length > 0 ? countWaiting(failing) : waiting;
      const [nextMessage, pressed] = await Promise.all([
        findNextMessage(prisma, outage, app, timeZone),
        tellTryNow(prisma, outage, app.name),
      ]);
      return [
        ...stoppedRows,
        {
          ...row,
          kind: "failing" as const,
          isRateLimited,
          waiting: held,
          isTried: true,
          title: app.name,
          facts: [
            [
              tellSince(outage, timeZone),
              tellPace(failing, timeZone),
              nextMessage,
            ]
              .filter(Boolean)
              .join(" "),
            [tellSaved(held), tellLastReply(failing)].filter(Boolean).join(" "),
            pressed,
          ].filter(Boolean),
          code,
          outageId: outage.id,
          isBeingTried: failing.some((route) => route.isBeingChecked),
          /** Changes with each reply that comes while it fails. */
          lastReplyAt: failing
            .map((route) => route.lastReply?.finishedAt?.toISOString())
            .join(),
        },
      ];
    }),
  );
  return rows.flat();
}

/** The code line of a row has only the newest merge. The outage's panel has the others. */
async function findNewestMerge(prisma: PrismaClient, app: App, outage: Outage) {
  const line = await findCodeLine(prisma, app.accountId, outage.id);
  return line && { ...line, earlier: [] };
}

/** What came of the owner's last Try now, until we try the app again by ourselves. */
async function tellTryNow(
  prisma: PrismaClient,
  { id: outageId, appId, pausedAt }: Outage,
  app: string,
) {
  const press = await prisma.ownerRestart.findFirst({
    where: { appId, at: { gte: pausedAt } },
    orderBy: { at: "desc" },
  });
  if (press?.button !== "try_now") return "";
  const { at } = press;
  // It tried each sender that we had paused by then, but not one whose check was already on its way.
  const pauses = await prisma.routePause.findMany({
    where: {
      outageId,
      startedAt: { lte: at },
      OR: [{ endedAt: null }, { endedAt: { gt: at } }],
      route: {
        tries: {
          none: {
            outageId,
            kind: "check",
            startedAt: { lt: at },
            OR: [{ finishedAt: null }, { finishedAt: { gt: at } }],
          },
        },
      },
    },
    select: { routeId: true },
  });
  const pressed = pauses.map(({ routeId }) => routeId);
  // A second check of any of them is one of our own.
  const since = await prisma.try.findMany({
    where: {
      outageId,
      routeId: { in: pressed },
      kind: "check",
      startedAt: { gte: at },
    },
    orderBy: { startedAt: "asc" },
    take: pressed.length + 1,
    select: { routeId: true, outcome: true, replyCode: true, reason: true },
  });
  const tried = new Set(since.map(({ routeId }) => routeId));
  const last = since.findLast(({ outcome }) => outcome === "failure");
  return last && since.length === tried.size
    ? `You pressed Try now. ${tellReply(app, last)} Still ${failingWord(isRateLimit(last))}.`
    : "";
}

type FoundRoute = NonNullable<
  Awaited<ReturnType<typeof findApp>>
>["routes"][number];

const countWaiting = (routes: FoundRoute[]) =>
  routes.reduce((sum, { waiting }) => sum + waiting, 0);

const tellWaiting = (waiting: number) =>
  `${waiting === 0 ? "No events" : count(waiting, "event")} waiting.`;

const tellSaved = (waiting: number) =>
  waiting === 0
    ? tellWaiting(waiting)
    : `${count(waiting, "event")} waiting, nothing is lost.`;

function tellLastReply(routes: FoundRoute[]) {
  const [last] = routes
    .flatMap(({ lastReply }) => lastReply ?? [])
    .toSorted(
      (one, other) => Number(other.finishedAt) - Number(one.finishedAt),
    );
  return last ? `Last reply: ${replyInWords(last)}.` : "";
}

/** What she can do about the stuck events of senders that she turned off. */
function tellOff(
  routes: { sender: { name: string } }[],
  events: number,
  stuck: number,
) {
  const senders = tellSenders(routes);
  const turnOn = `Turn ${routes.length === 1 ? "it" : "them"} on to re-send ${events === 1 ? "it" : "them"}.`;
  return events === stuck
    ? `You turned off ${senders}. ${turnOn}`
    : `${events.toLocaleString("en-IN")} of them ${events === 1 ? "is" : "are"} from ${senders}, which you turned off. ${turnOn}`;
}

async function findStuck(prisma: PrismaClient, accountId: string, apps: App[]) {
  const counts = await prisma.delivery.groupBy({
    by: ["appId", "routeId"],
    where: { state: "stuck", appId: { in: apps.map(({ id }) => id) } },
    _count: true,
  });
  const rows = await Promise.all(
    apps.map(async ({ id, name, routes }) => {
      const its = routes.map((route) => ({
        ...route,
        stuck: counts.find(({ routeId }) => routeId === route.id)?._count ?? 0,
      }));
      const sum = (some: typeof its) =>
        some.reduce((total, route) => total + route.stuck, 0);
      const stuck = sum(its);
      if (stuck === 0) return [];
      const off = its.filter((route) => !route.isOn && route.stuck > 0);
      const resendable = stuck - sum(off);
      const [{ events }, newest] = await Promise.all([
        findEvents(
          prisma,
          accountId,
          { ...STUCK, appId: id },
          STUCK_EVENTS_SHOWN,
        ),
        prisma.delivery.findFirst({
          where: { state: "stuck", appId: id },
          orderBy: { finishedAt: "desc" },
          select: {
            tries: {
              where: { outcome: "failure" },
              orderBy: { startedAt: "desc" },
              take: 1,
            },
          },
        }),
      ]);
      const [lastReply] = newest?.tries ?? [];
      const failed = `Failed ${count(rules.triesPerDelivery, "time")}${stuck === 1 ? "" : " each"}.`;
      return [
        {
          kind: "stuck" as const,
          app: { id, name },
          title: `${count(stuck, "event")} to ${name}`,
          facts: [
            lastReply
              ? `${failed} Last reply: ${replyInWords(lastReply)}.`
              : failed,
            ...(off.length > 0
              ? [tellOff(off, stuck - resendable, stuck)]
              : []),
          ],
          stuck,
          /** The ones from senders that are on. The others can be re-sent once she turns their sender on. */
          resendable,
          sendersOff: off.length,
          /** The newest few of them. */
          events,
        },
      ];
    }),
  );
  return rows.flat();
}

async function tellLastDay(prisma: PrismaClient, accountId: string) {
  // An event with no delivery went to no app, so it is not a delivered one.
  const [events] = await prisma.$queryRaw<
    { arrived: number; delivered: number; waiting: number }[]
  >`
    select count(*)::int as arrived, count(*) filter (where "isDelivered")::int as delivered,
      count(*) filter (where "isWaiting")::int as waiting
    from (
      select bool_and(delivery.state = 'delivered') as "isDelivered", bool_or(delivery.state = 'waiting') as "isWaiting"
      from "Event" event left join "Delivery" delivery on delivery."eventId" = event.id
      where event."accountId" = ${accountId}::uuid and event."receivedAt" >= ${new Date(Date.now() - DAY_MS)}
      group by event.id
    ) event`;
  const { arrived = 0, delivered = 0, waiting = 0 } = events ?? {};
  if (arrived === 0) return "No events arrived in the last 24 hours.";
  if (arrived === 1)
    return `The 1 event from the last 24 hours ${delivered === 1 ? "was delivered" : waiting === 1 ? "is on its way" : "was not delivered"}.`;
  if (delivered === arrived)
    return `All ${count(arrived, "event")} from the last 24 hours were delivered.`;
  const onTheirWay =
    waiting === 0
      ? ""
      : waiting === 1
        ? ", 1 is on its way"
        : `, ${waiting.toLocaleString("en-IN")} are on their way`;
  return `${delivered.toLocaleString("en-IN")} of ${count(arrived, "event")} from the last 24 hours were delivered${onTheirWay}.`;
}
