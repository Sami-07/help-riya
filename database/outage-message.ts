import type { Outage, Prisma, PrismaClient } from "./generated/client.ts";
import {
  countEmails,
  failingMessageDueAt,
  outageMessageId,
} from "./message.ts";
import { rules } from "./rules.ts";
import { atClock, clock, count, failingWord, time } from "./words.ts";

type App = Prisma.AppGetPayload<{ include: { account: true } }>;

/** When the "failing" message of an open outage goes out, or that it is out. Empty when none is on its way. */
export async function findNextMessage(
  prisma: PrismaClient,
  outage: Outage & { isRateLimited: boolean },
  app: App,
  timeZone: string | null,
) {
  if (!outage.waitsFrom) return "";
  const sent = await prisma.message.findUnique({
    where: { id: outageMessageId("failing", outage) },
  });
  if (sent)
    return `${sent.outcome === "emailed" ? "We emailed you" : "We posted a message here"} ${atClock(sent.createdAt, timeZone)}.`;
  if (app.pausedByOwnerAt) return "";
  // It goes out only while we try the app. After a Resume or an answer that is not so, until it fails again.
  const tried = await prisma.route.count({
    where: {
      outageId: outage.id,
      isOn: true,
      state: "paused",
      checkingStoppedAt: null,
    },
  });
  if (tried === 0) return "";
  const dueAt = failingMessageDueAt(app, outage.waitsFrom);
  const { startsAgainAt } = await countEmails(
    prisma,
    app.accountId,
    new Date(Date.now()),
  );
  const isEmailed =
    app.account.hasRealInbox && (!startsAgainAt || startsAgainAt <= dueAt);
  const goesOut = isEmailed ? "email you" : "post a message here";
  return dueAt.getTime() > Date.now()
    ? `If it is still ${failingWord(outage.isRateLimited)} at ${time(dueAt, timeZone)}, we will ${goesOut}.`
    : `We will ${goesOut} in a moment.`;
}

/** Whether the owner was emailed about an outage, or why not. Empty while there is nothing to say yet. */
export async function tellMessage(
  prisma: PrismaClient,
  outage: Outage & {
    recoveredAt: Date | null;
    overAt: Date | null;
    isRateLimited: boolean;
  },
  timeZone: string | null,
) {
  const [messages, app] = await Promise.all([
    prisma.message.findMany({
      where: { outageId: outage.id },
      orderBy: { createdAt: "asc" },
    }),
    prisma.app.findUniqueOrThrow({
      where: { id: outage.appId },
      include: { account: true },
    }),
  ]);
  const [first] = messages;
  if (first) {
    const [emailed, ...later] = messages.filter(
      ({ outcome }) => outcome === "emailed",
    );
    if (emailed) {
      const at = atClock(emailed.createdAt, timeZone);
      if (emailed.kind === "working_again")
        return `We emailed you ${at} when it was working.`;
      const again = later.find(({ kind }) => kind === "working_again");
      return `We emailed you ${at}${again ? `, and again ${atClock(again.createdAt, timeZone)} when it was working` : ""}.`;
    }
    const at = atClock(first.createdAt, timeZone);
    const inMessages = `The message from ${at.replace(/^(at|on) /, "")} is in Messages.`;
    switch (first.outcome) {
      case "no_real_inbox":
        return `No email was sent, because this login has no real inbox. ${inMessages}`;
      case "limit_reached":
        return `No email was sent, because the limit of ${count(rules.emailsPerAccount, "email")} in 24 hours was reached. ${inMessages}`;
      case "refused":
        return `The email could not be sent. ${inMessages}`;
      case null:
        return "We are sending you an email.";
    }
  }
  if (!outage.overAt) return findNextMessage(prisma, outage, app, timeZone);
  if (!outage.endedAt) return "";
  const dueAt = failingMessageDueAt(app, outage.waitsFrom ?? outage.pausedAt);
  const none = "No email was sent about it";
  if (outage.overAt < dueAt) {
    const { minutesBeforeFailingMessage: minutes } = app;
    const isOne = minutes === 1;
    const again =
      outage.waitsFrom && outage.waitsFrom > outage.pausedAt
        ? ` We counted ${isOne ? "it" : "them"} again from ${clock(outage.waitsFrom, timeZone)}.`
        : "";
    return `${none}, because it ended before your ${count(minutes, "minute")} ${isOne ? "was" : "were"} up.${again}`;
  }
  const pause = await prisma.ownerPause.findFirst({
    where: {
      appId: outage.appId,
      startedAt: { lte: dueAt },
      OR: [{ endedAt: null }, { endedAt: { gte: dueAt } }],
    },
  });
  return pause ? `${none}, because you had paused ${app.name}.` : `${none}.`;
}
