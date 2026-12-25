import { findApp } from "./app.ts";
import { findEvents, matching } from "./events.ts";
import type { Prisma, PrismaClient } from "./generated/client.ts";
import {
  countCustomers,
  customersInWords,
  findOutages,
  findResendable,
} from "./outage.ts";
import { findCodeLine } from "./merge.ts";
import { outageMessageId } from "./message.ts";
import { findNextMessage } from "./outage-message.ts";
import { rules } from "./rules.ts";
import {
  atClock,
  clock,
  count,
  every,
  fromTo,
  howLong,
  replyInWords,
} from "./words.ts";

const DAY_MS = 86_400_000;
const STUCK_EVENTS_SHOWN = 5;
// What is stuck on the way of a sender she turned off cannot be re-sent, so it does not need her.
const STUCK = { state: "stuck", isRouteOn: true } as const;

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
      routes: { where: { isOn: true } },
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
  const handled = await findHandled(prisma, apps, outages, timeZone);
  const paused = states.filter(is("paused"));
  const stopped = states.filter(is("stopped"));
  const failing = states.filter(is("failing"));
  const resumed = outages.flatMap((outage) => {
    const { app, pausesEndedAt, recoveredAt, endedAt } = outage;
    const isShown = states.some((row) => row.app.id === app.id);
    if (endedAt || !pausesEndedAt || isShown) return [];
    const { id: outageId, waited, delivered, stuck, waiting } = outage;
    return [
      {
        kind: recoveredAt
          ? ("sending_again" as const)
          : ("trying_again" as const),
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
  const areFailing = tellApps(failing, ["is failing", "are failing"]);
  const sentence =
    things > 0
      ? `${count(things, thing)} ${things === 1 ? "needs" : "need"} you.`
      : areFailing || "Nothing needs you.";

  const failures = handled.reduce((sum, row) => sum + row.outages.length, 0);
  const isOne = failures === 1;
  const became = handled.every(({ isWithoutYou }) => isWithoutYou)
    ? `${isOne ? "was" : "were"} handled without you`
    : `${isOne ? "is" : "are"} over`;
  const under =
    things === 0 && areFailing
      ? !failing.some(({ isTold }) => isTold)
        ? "You don't need to do anything yet."
        : `When ${failing.length === 1 ? "the app answers, we will send everything that is waiting" : "an app answers, we will send everything that is waiting for it"}. You do not need to re-send anything.`
      : [
          areFailing,
          tellApps(
            resumed.filter(({ kind }) => kind === "trying_again"),
            [
              "was failing, and we are trying it again",
              "were failing, and we are trying them again",
            ],
          ),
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
  const [apps, events] = await Promise.all([
    prisma.app.findMany({
      where: { accountId },
      orderBy: { id: "asc" },
      include: {
        routes: {
          where: { isOn: true },
          include: { sender: { select: { name: true } } },
        },
        outages: { where: { endedAt: null, waitsFrom: { not: null } } },
      },
    }),
    prisma.event.count({
      where: { accountId, receivedAt: { gte: new Date(Date.now() - DAY_MS) } },
    }),
  ]);
  if (apps.length === 0)
    return { tone: "warn" as const, text: "No apps yet", events };
  const paused = apps.filter(({ pausedByOwnerAt }) => pausedByOwnerAt);
  const down = apps.flatMap(({ name, pausedByOwnerAt, routes, outages }) => {
    const held = routes.filter(({ state }) => state === "paused");
    if (pausedByOwnerAt || held.length === 0) return [];
    const stopped = held.filter(({ checkingStoppedAt }) => checkingStoppedAt);
    const isTried = stopped.length < held.length;
    return [{ app: { name }, stopped, isTried, outages }];
  });
  const failing = down.filter(({ isTried }) => isTried);
  const [stuck, told] = await Promise.all([
    prisma.event.count({ where: matching(accountId, STUCK) }),
    prisma.message.count({
      where: {
        id: {
          in: failing.flatMap(({ outages }) =>
            outages.map((outage) => outageMessageId("failing", outage)),
          ),
        },
      },
    }),
  ]);
  const needs = [
    ...(stuck > 0 ? [count(stuck, "stuck event")] : []),
    ...paused.map(({ name }) => `${name} paused by you`),
    ...down.flatMap(({ app, stopped, isTried }) => {
      if (stopped.length === 0) return [];
      return isTried
        ? `${app.name} is failing and we stopped trying ${tellSenders(stopped)}`
        : `${app.name} has failed and we stopped trying`;
    }),
  ];
  if (needs.length > 0)
    return { tone: "trouble" as const, text: needs.join(", "), events };
  const areFailing = tellApps(failing, ["is failing", "are failing"]);
  if (areFailing)
    return {
      tone: "warn" as const,
      text:
        told === 0
          ? `${areFailing} Nothing needs you yet`
          : areFailing.replace(/\.$/, ""),
      events,
    };
  return { tone: "good" as const, text: "Nothing needs you", events };
}

/** "Stripe" or "Stripe and GitHub" */
const tellSenders = (routes: { sender: { name: string } }[]) =>
  new Intl.ListFormat("en-GB").format(routes.map(({ sender }) => sender.name));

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
  timeZone: string | null,
) {
  const ended = outages.filter(({ endedAt }) => endedAt).toReversed();
  const [resendable, presses] = await Promise.all([
    findResendable(
      prisma,
      ended.filter(({ stuck }) => stuck > 0).map(({ id }) => id),
    ),
    prisma.ownerRestart.findMany({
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
    }),
  ]);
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
          /** The record of an outage stays, so this tells whether its Stuck events still need her. */
          stillStuck: resendable.filter(
            ({ outageId }) => outageId === outage.id,
          ).length,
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
        await countCustomers(
          prisma,
          over.map((outage) => outage.id),
        ),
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

type App = Prisma.AppGetPayload<{ include: { account: true; routes: true } }>;

/** A row for each app that is Paused by its owner or Failing. */
async function findStates(
  prisma: PrismaClient,
  apps: App[],
  timeZone: string | null,
) {
  const rows = await Promise.all(
    apps.map(async (app) => {
      const isFailing = app.routes.some(({ state }) => state === "paused");
      if (!app.pausedByOwnerAt && !isFailing) return [];
      const found = await findApp(prisma, app.accountId, app.id);
      if (!found) return [];
      const { waiting, pausedByOwnerAt } = found;
      const row = { app: { id: app.id, name: app.name }, waiting };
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
        ];

      const [outage] = found.outages;
      // It answered between the two reads.
      if (found.state !== "failing" || !outage) return [];
      const down = found.routes.filter(({ state }) => state === "paused");
      const stopped = down.filter((route) => route.checkingStoppedAt);
      const failing = down.filter((route) => !route.checkingStoppedAt);
      const line = await findCodeLine(prisma, app.accountId, outage.id);
      // Here only the newest merge. The outage's panel has the others.
      const code = line && { ...line, earlier: [] };
      const saved = countWaiting(stopped);
      const stoppedRows =
        stopped.length === 0
          ? []
          : [
              {
                ...row,
                kind: "stopped" as const,
                waiting: saved,
                title: `${app.name} has failed for ${howLong(Date.now() - outage.failingSince.getTime())}`,
                facts: [
                  `We have stopped trying${failing.length > 0 ? ` ${tellSenders(stopped)}` : ""}. ${saved === 1 ? "1 event is" : `${saved === 0 ? "No events" : count(saved, "event")} are`} saved. Press Resume when the app is fixed.`,
                  tellLastReply(stopped),
                ].filter(Boolean),
                // Once for each app: the failing row has it when there is one.
                code: failing.length > 0 ? null : code,
                outageId: outage.id,
              },
            ];
      if (failing.length === 0) return stoppedRows;
      const held = stopped.length > 0 ? countWaiting(failing) : waiting;
      const nextMessage = await findNextMessage(prisma, outage, app, timeZone);
      return [
        ...stoppedRows,
        {
          ...row,
          kind: "failing" as const,
          waiting: held,
          /** The message about it is out, and it says "Action needed". */
          isTold: nextMessage.isOut,
          title: app.name,
          facts: [
            [
              `Failing since ${clock(outage.failingSince, timeZone)}.`,
              `We try again every ${every(Math.min(...failing.flatMap((route) => route.secondsBetweenChecks ?? [])))}.`,
              nextMessage.words,
            ]
              .filter(Boolean)
              .join(" "),
            [tellWaiting(held), tellLastReply(failing)]
              .filter(Boolean)
              .join(" "),
          ],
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

type FoundRoute = NonNullable<
  Awaited<ReturnType<typeof findApp>>
>["routes"][number];

const countWaiting = (routes: FoundRoute[]) =>
  routes.reduce((sum, { waiting }) => sum + waiting, 0);

const tellWaiting = (waiting: number) =>
  `${waiting === 0 ? "No events" : count(waiting, "event")} waiting.`;

function tellLastReply(routes: FoundRoute[]) {
  const [last] = routes
    .flatMap(({ lastReply }) => lastReply ?? [])
    .toSorted(
      (one, other) => Number(other.finishedAt) - Number(one.finishedAt),
    );
  return last ? `Last reply: ${replyInWords(last)}.` : "";
}

async function findStuck(prisma: PrismaClient, accountId: string, apps: App[]) {
  const counts = await prisma.delivery.groupBy({
    by: ["appId", "routeId"],
    where: { state: "stuck", appId: { in: apps.map(({ id }) => id) } },
    _count: true,
  });
  const rows = await Promise.all(
    apps.map(async ({ id, name, routes }) => {
      const isOn = (routeId: string) => routes.some(({ id }) => id === routeId);
      const its = counts.filter(({ appId }) => appId === id);
      const sum = (some: typeof its) =>
        some.reduce((total, { _count }) => total + _count, 0);
      const stuck = sum(its.filter(({ routeId }) => isOn(routeId)));
      if (stuck === 0) return [];
      const left = sum(its) - stuck;
      const isOneOff = its.filter(({ routeId }) => !isOn(routeId)).length === 1;
      const [{ events }, newest] = await Promise.all([
        findEvents(
          prisma,
          accountId,
          { ...STUCK, appId: id },
          STUCK_EVENTS_SHOWN,
        ),
        prisma.delivery.findFirst({
          where: {
            state: "stuck",
            routeId: { in: routes.map((route) => route.id) },
          },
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
            // "Look at them first" lists these as well.
            ...(left > 0
              ? [
                  `${left.toLocaleString("en-IN")} more ${left === 1 ? "is" : "are"} from ${isOneOff ? "a sender" : "senders"} you turned off, so ${left === 1 ? "it" : "they"} can't be re-sent until you turn ${isOneOff ? "the sender" : "them"} on again.`,
                ]
              : []),
          ],
          stuck,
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
