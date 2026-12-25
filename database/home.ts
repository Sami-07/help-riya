import { findApp } from "./app.ts";
import { findEvents } from "./events.ts";
import type { Prisma, PrismaClient } from "./generated/client.ts";
import {
  countCustomers,
  countStillStuck,
  customersInWords,
  findOutages,
} from "./outage.ts";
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
      // What is stuck on the way of a sender she turned off cannot be re-sent, so it does not need her.
      routes: { where: { isOn: true } },
    },
  });
  const [stuck, states, outages] = await Promise.all([
    findStuck(prisma, accountId, apps),
    findStates(prisma, apps, timeZone),
    findOutages(prisma, accountId),
  ]);
  const handled = await findHandled(prisma, apps, outages, timeZone);
  const paused = states.filter(is("paused"));
  const stopped = states.filter(is("stopped"));
  const failing = states.filter(is("failing"));
  const sendingAgain = outages.flatMap((outage) => {
    const { app, recoveredAt, endedAt } = outage;
    const isShown = states.some((row) => row.app.id === app.id);
    if (endedAt || !recoveredAt || isShown) return [];
    const { id: outageId, waited, delivered, stuck, waiting } = outage;
    return [
      {
        kind: "sending_again" as const,
        app,
        title: app.name,
        facts: [
          `Answers again since ${clock(recoveredAt, timeZone)}. We are sending what waited.`,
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
  const happeningNow = [...failing, ...sendingAgain];

  const stuckEvents = stuck.reduce((sum, row) => sum + row.stuck, 0);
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
  const under =
    things === 0 && areFailing
      ? !failing.some(({ isTold }) => isTold)
        ? "You don't need to do anything yet."
        : `When ${failing.length === 1 ? "the app answers, we will send everything that is waiting" : "an app answers, we will send everything that is waiting for it"}. You do not need to re-send anything.`
      : [
          areFailing,
          tellApps(sendingAgain, [
            "answers again, and we are sending what waited",
            "answer again, and we are sending what waited",
          ]),
          failures > 0 &&
            `${failures === 1 ? "One failure" : count(failures, "failure")} in the last 24 hours ${failures === 1 ? "was" : "were"} handled without you.`,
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
        routes: { where: { isOn: true } },
        outages: { where: { endedAt: null, waitsFrom: { not: null } } },
      },
    }),
    prisma.event.count({
      where: { accountId, receivedAt: { gte: new Date(Date.now() - DAY_MS) } },
    }),
  ]);
  const paused = apps.filter(({ pausedByOwnerAt }) => pausedByOwnerAt);
  const down = apps.flatMap(({ name, pausedByOwnerAt, routes, outages }) => {
    const held = routes.filter(({ state }) => state === "paused");
    if (pausedByOwnerAt || held.length === 0) return [];
    const hasStopped = held.every(({ checkingStoppedAt }) => checkingStoppedAt);
    return [{ app: { name }, hasStopped, outages }];
  });
  const failing = down.filter(({ hasStopped }) => !hasStopped);
  const [stuck, told] = await Promise.all([
    prisma.delivery.count({
      where: {
        state: "stuck",
        routeId: {
          in: apps.flatMap(({ routes }) => routes.map(({ id }) => id)),
        },
      },
    }),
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
    ...down.flatMap(({ app, hasStopped }) =>
      hasStopped ? `${app.name} has failed and we stopped trying` : [],
    ),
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
  const rows = await Promise.all(
    apps.map(async ({ id, name }) => {
      const over = await Promise.all(
        outages
          .filter(({ app, endedAt }) => app.id === id && endedAt)
          .toReversed()
          .map(async (outage) => ({
            ...outage,
            when: fromTo(
              outage.startedAt,
              outage.recoveredAt ?? new Date(),
              timeZone,
            ),
            lasted: howLong(outage.lastedMs),
            /** The record of an outage stays, so this tells whether its Stuck events still need her. */
            stillStuck:
              outage.stuck > 0 ? await countStillStuck(prisma, outage.id) : 0,
          })),
      );
      const last = over.at(-1);
      if (!last) return [];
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
          // It never took an event again when its owner turned the failing sender off.
          status:
            last.delivered > 0 ? ("Recovered" as const) : ("Ended" as const),
          title: isOne
            ? `${name} failed for ${last.lasted}`
            : `${name} failed ${count(over.length, "time")} in the last 24 hours, for ${howLong(lastedMs)} in total.`,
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
      const { waiting, pausedByOwnerAt, lastReply } = found;
      const row = { app: { id: app.id, name: app.name }, waiting };
      const areWaiting = `${waiting === 0 ? "No events" : count(waiting, "event")} waiting.`;
      if (pausedByOwnerAt)
        return [
          {
            ...row,
            kind: "paused" as const,
            title: app.name,
            facts: [
              `${areWaiting} You paused it ${atClock(pausedByOwnerAt, timeZone)}.`,
            ],
          },
        ];

      const [outage] = found.outages;
      // It answered between the two reads.
      if (found.state !== "failing" || !outage) return [];
      const replied = lastReply
        ? `Last reply: ${replyInWords(lastReply)}.`
        : "";
      const failing = found.routes.filter(({ state }) => state === "paused");
      const checked = failing.flatMap(
        (route) => route.secondsBetweenChecks ?? [],
      );
      if (checked.length === 0)
        return [
          {
            ...row,
            kind: "stopped" as const,
            title: `${app.name} has failed for ${howLong(Date.now() - outage.failingSince.getTime())}`,
            facts: [
              `We have stopped trying. ${waiting === 1 ? "1 event is" : `${waiting === 0 ? "No events" : count(waiting, "event")} are`} saved. Press Resume when the app is fixed.`,
              replied,
            ].filter(Boolean),
            outageId: outage.id,
          },
        ];
      const nextMessage = await findNextMessage(prisma, outage, app, timeZone);
      return [
        {
          ...row,
          kind: "failing" as const,
          /** The message about it is out, and it says "Action needed". */
          isTold: nextMessage.isOut,
          title: app.name,
          facts: [
            [
              `Failing since ${clock(outage.failingSince, timeZone)}.`,
              `We try again every ${every(Math.min(...checked))}.`,
              nextMessage.words,
            ]
              .filter(Boolean)
              .join(" "),
            [areWaiting, replied].filter(Boolean).join(" "),
          ],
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

async function findStuck(prisma: PrismaClient, accountId: string, apps: App[]) {
  const counts = await prisma.delivery.groupBy({
    by: ["appId"],
    where: {
      state: "stuck",
      routeId: {
        in: apps.flatMap(({ routes }) => routes.map(({ id }) => id)),
      },
    },
    _count: true,
  });
  const rows = await Promise.all(
    apps.map(async ({ id, name, routes }) => {
      const stuck = counts.find(({ appId }) => appId === id)?._count ?? 0;
      if (stuck === 0) return [];
      const [{ events }, newest] = await Promise.all([
        findEvents(
          prisma,
          accountId,
          { state: "stuck", appId: id },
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
