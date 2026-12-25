import type { Outage, Prisma, PrismaClient } from "./generated/client.ts";
import {
  countEmails,
  failingMessageDueAt,
  outageMessageId,
} from "./message.ts";
import { rules } from "./rules.ts";
import { atClock, count, time } from "./words.ts";

type App = Prisma.AppGetPayload<{ include: { account: true } }>;

/** When the "failing" message of an open outage goes out, or that it is out. No words when none is on its way. */
export async function findNextMessage(
  prisma: PrismaClient,
  outage: Outage,
  app: App,
  timeZone: string | null,
) {
  if (!outage.waitsFrom || app.pausedByOwnerAt)
    return { isOut: false, words: "" };
  const sent = await prisma.message.findUnique({
    where: { id: outageMessageId("failing", outage) },
  });
  if (sent)
    return {
      isOut: true,
      words: `${sent.outcome === "emailed" ? "We emailed you" : "We posted a message here"} ${atClock(sent.createdAt, timeZone)}.`,
    };
  const dueAt = failingMessageDueAt(app, outage.waitsFrom);
  const { startsAgainAt } = await countEmails(
    prisma,
    app.accountId,
    new Date(Date.now()),
  );
  const isEmailed =
    app.account.hasRealInbox && (!startsAgainAt || startsAgainAt <= dueAt);
  const goesOut = isEmailed ? "email you" : "post a message here";
  const words =
    dueAt.getTime() > Date.now()
      ? `If it is still failing at ${time(dueAt, timeZone)}, we will ${goesOut}.`
      : `We will ${goesOut} in a moment.`;
  return { isOut: false, words };
}

/** Whether the owner was emailed about an outage, or why not. Empty while there is nothing to say yet. */
export async function tellMessage(
  prisma: PrismaClient,
  outage: Outage & { recoveredAt: Date | null },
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
    const at = atClock(first.createdAt, timeZone);
    const again = messages.findLast(({ kind }) => kind === "working_again");
    const inMessages = `The message from ${at.replace(/^(at|on) /, "")} is in Messages.`;
    switch (first.outcome) {
      case "emailed":
        return `We emailed you ${at}${again?.outcome === "emailed" ? `, and again ${atClock(again.createdAt, timeZone)} when it was working` : ""}.`;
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
  if (!outage.recoveredAt)
    return (await findNextMessage(prisma, outage, app, timeZone)).words;
  if (!outage.endedAt) return "";
  const dueAt = failingMessageDueAt(app, outage.waitsFrom ?? outage.pausedAt);
  const none = "No email was sent about it";
  if (outage.recoveredAt < dueAt) {
    const { minutesBeforeFailingMessage: minutes } = app;
    return `${none}, because it ended before your ${count(minutes, "minute")} ${minutes === 1 ? "was" : "were"} up.`;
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
