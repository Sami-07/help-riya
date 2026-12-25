import type { createPrisma } from "database/client";
import type pg from "pg";
import { expect } from "vitest";
import type { ReceivedRequest } from "./play-apps.ts";
import type { playResend } from "./play-resend.ts";

// How far the clock of a request at the app may be from the try it belongs to. Both run on this machine.
const SLACK_MS = 250;

type App = { requests: Pick<ReceivedRequest, "eventId" | "at">[] };

/**
 * Runs after every case, once the worker has stopped: what the apps got, what is recorded and what is still queued
 * must tell the same story.
 */
export async function checkNothingDisagrees(
  prisma: ReturnType<typeof createPrisma>,
  pool: pg.Pool,
  apps: { all: () => App[]; byUrl: (url: string) => App | undefined },
  queueSchema = "pgboss",
) {
  const deliveries = await prisma.delivery.findMany({
    include: {
      app: { include: { ownerPauses: true } },
      route: true,
      tries: { orderBy: { startedAt: "asc" } },
    },
  });
  const { rows: jobs } = await pool.query<{
    id: string;
    deliveryId: string | null;
    routeId: string | null;
  }>(
    `select id, data ->> 'deliveryId' as "deliveryId", data ->> 'routeId' as "routeId" from ${queueSchema}.job where state in ('created', 'retry', 'active')`,
  );
  const disagreements: string[] = [];
  const unmatched = new Set(apps.all().flatMap((app) => app.requests));

  for (const route of await prisma.route.findMany({
    include: { app: true },
  })) {
    const itsJobs = jobs.filter((job) => job.routeId === route.id);
    if (route.app.pausedByOwnerAt !== null && itsJobs.length > 0)
      disagreements.push(
        `Route ${route.id} is Paused by its owner and has a job`,
      );
    if (itsJobs.some((job) => job.id !== route.jobId))
      disagreements.push(`Route ${route.id} has a job it does not expect`);
    if (route.jobId !== null && itsJobs.length === 0)
      disagreements.push(`Route ${route.id} expects a job that is not there`);
    if (
      route.state === "paused" &&
      route.app.pausedByOwnerAt === null &&
      (route.jobId === null) !== (route.checkingStoppedAt !== null)
    )
      disagreements.push(`Route ${route.id} is Paused and never checked again`);
    if (route.state === "paused" && route.outageId === null)
      disagreements.push(`Route ${route.id} is Paused and in no outage`);
    const isCatchingUp =
      route.jobId !== null || route.app.pausedByOwnerAt !== null;
    if (
      route.outageId !== null &&
      (!route.isOn || (route.state === "sending" && !isCatchingUp))
    )
      disagreements.push(
        `Route ${route.id} is still in an outage and neither Paused nor catching up`,
      );
  }

  for (const outage of await prisma.outage.findMany({
    include: { routes: { where: { isOn: true } } },
  })) {
    const isOver =
      outage.routes.length === 0 &&
      !deliveries.some(
        ({ outageId, state }) => outageId === outage.id && state === "waiting",
      );
    if (isOver !== (outage.endedAt !== null))
      disagreements.push(
        `Outage ${outage.id} is ${isOver ? "over and still open" : "not over and has an end"}`,
      );
  }

  for (const delivery of deliveries) {
    const { id, state, jobId, app, route, eventId, tries } = delivery;
    const requests = apps
      .byUrl(app.url)
      ?.requests.filter((request) => request.eventId === eventId);
    for (const { startedAt, finishedAt, replyCode, outcome, reason } of tries) {
      // Then a request in its time belongs to no try, or to a later one.
      if (reason?.startsWith("Not sent.")) continue;
      const from = startedAt.getTime() - SLACK_MS;
      const to = (finishedAt?.getTime() ?? Infinity) + SLACK_MS;
      const request = requests?.find(
        (one) => unmatched.has(one) && one.at >= from && one.at <= to,
      );
      if (request) unmatched.delete(request);
      else if (replyCode !== null)
        disagreements.push(`${id} has a reply to a request no app got`);
      if (outcome === null) disagreements.push(`${id} has an open try`);
    }

    // A held delivery waits for its route: for the next check, the rest of the catch-up or the owner.
    const isHeld =
      jobId === null &&
      (route.state === "paused" ||
        route.jobId !== null ||
        app.pausedByOwnerAt !== null);
    if (
      state === "waiting" &&
      isHeld &&
      delivery.outageId !== route.outageId &&
      // Held by its owner, it can still be in an outage that its route has left.
      (route.outageId !== null || app.ownerPauses.length === 0)
    )
      disagreements.push(`${id} is held and not in the outage of its route`);
    if (
      state === "waiting" &&
      !isHeld &&
      !jobs.some((job) => job.deliveryId !== null && job.id === jobId)
    )
      disagreements.push(`${id} is Waiting and nothing will ever send it`);
  }
  // A job may send another delivery than the one it was made for, but only one, and of the same route.
  for (const job of jobs.filter(({ deliveryId }) => deliveryId !== null)) {
    const expecting = deliveries.filter(
      ({ state, jobId }) => state === "waiting" && jobId === job.id,
    );
    if (expecting.length !== 1)
      disagreements.push(
        `${String(expecting.length)} waiting deliveries expect job ${job.id}`,
      );
    const madeFor = deliveries.find(({ id }) => id === job.deliveryId);
    if (expecting.some(({ routeId }) => routeId !== madeFor?.routeId))
      disagreements.push(`Job ${job.id} was made for another route`);
  }
  for (const { eventId } of unmatched)
    disagreements.push(`An app got ${eventId} and no try says so`);

  expect(disagreements).toEqual([]);
}

/** The words of a message as the text of its email has them: each link's address stands behind its sentence. */
const textOf = ({ appId, body }: { appId: string; body: string }) =>
  `${body.replaceAll(
    /(See the current list here|Re-send (?:it|them) in Catchup when the app is ready)\.$/gm,
    `$1: https://catchup.test/events?state=stuck&app=${appId}`,
  )}: https://catchup.test/apps/${appId}`;

/**
 * Every email that Resend sent is a message with the same words and with links to its own app, and only those messages
 * say they were emailed.
 */
export async function checkMessagesAgree(
  prisma: ReturnType<typeof createPrisma>,
  { sent }: Pick<Awaited<ReturnType<typeof playResend>>, "sent">,
) {
  const messages = await prisma.message.findMany();
  const emailed = messages.filter(({ outcome }) => outcome === "emailed");
  const byKey = <Row extends { key: string }>(rows: Row[]) =>
    rows.toSorted((one, other) => one.key.localeCompare(other.key));
  expect(
    byKey(
      emailed.map((message) => ({
        key: message.id,
        subject: message.subject,
        text: textOf(message),
        links: textOf(message).match(/https:\/\/catchup\.test\S+/g),
        resendId: message.resendId,
      })),
    ),
  ).toEqual(
    byKey(
      [...sent].map(([key, { id, email }]) => ({
        key,
        subject: email.subject,
        text: email.text,
        links: [...email.html.matchAll(/<a [^>]*href="([^"]*)"/g)].map(
          ([, href]) => href?.replaceAll("&amp;", "&"),
        ),
        resendId: id,
      })),
    ),
  );
  expect(messages.filter(({ outcome }) => outcome === null)).toEqual([]);
}
