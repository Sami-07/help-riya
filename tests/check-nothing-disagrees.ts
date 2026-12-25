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
      app: true,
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

    const itsJobs = jobs.filter((job) => job.deliveryId === id);
    // A held delivery waits for its route: for the next check, the rest of the catch-up or the owner.
    const isHeld =
      jobId === null &&
      (route.state === "paused" ||
        route.jobId !== null ||
        app.pausedByOwnerAt !== null);
    if (
      state === "waiting" &&
      isHeld &&
      route.outageId !== null &&
      delivery.outageId !== route.outageId
    )
      disagreements.push(`${id} is held and not in the outage of its route`);
    if (
      state === "waiting" &&
      !isHeld &&
      !itsJobs.some((job) => job.id === jobId)
    )
      disagreements.push(`${id} is Waiting and nothing will ever send it`);
    if (state !== "waiting" && itsJobs.length > 0)
      disagreements.push(`${id} is ${state} and still has a job`);
  }
  for (const { eventId } of unmatched)
    disagreements.push(`An app got ${eventId} and no try says so`);

  expect(disagreements).toEqual([]);
}

/** Every email that Resend sent is a message with the same words, and only those messages say they were emailed. */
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
      emailed.map(({ id, subject, body, resendId }) => ({
        key: id,
        subject,
        body,
        resendId,
      })),
    ),
  ).toEqual(
    byKey(
      [...sent].map(([key, { id, email }]) => ({
        key,
        subject: email.subject,
        // The text of the link has its address behind it.
        body: email.text.replace(
          /: https:\/\/catchup\.test\/apps\/[0-9a-f-]+$/,
          "",
        ),
        resendId: id,
      })),
    ),
  );
  expect(messages.filter(({ outcome }) => outcome === null)).toEqual([]);
}
