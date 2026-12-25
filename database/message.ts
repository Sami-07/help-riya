import type {
  MessageKind,
  Outage,
  Prisma,
  PrismaClient,
} from "./generated/client.ts";
import { rules } from "./rules.ts";

/** The words that lead to the app's stuck events. A text that is split at them keeps them, at every odd place. */
export const STUCK_LINK =
  /(See the current list here|Re-send (?:it|them) in Catchup)/;

/** The key of a message about an outage. An outage that goes on after we had stopped trying can have each kind again. */
export function outageMessageId(
  kind: MessageKind,
  { appId, startedAt, pausedAt, waitsFrom }: Outage,
  dayNumber?: number,
) {
  const parts = [appId, kind, startedAt.toISOString()];
  if (waitsFrom && waitsFrom.getTime() !== pausedAt.getTime())
    parts.push(`again-${waitsFrom.toISOString()}`);
  if (dayNumber !== undefined) parts.push(`day-${String(dayNumber)}`);
  return parts.join(":");
}

export function failingMessageDueAt(
  app: { minutesBeforeFailingMessage: number },
  waitsFrom: Date,
) {
  const { minutesBeforeFailingMessage: minutes } = app;
  return new Date(
    waitsFrom.getTime() + minutes * rules.secondsPerMinuteOfWait * 1000,
  );
}

/**
 * When the "failing" message of an app that is failing goes out, or went out. Null when none is on its way: the app has
 * no open outage, or its owner has paused it.
 */
export async function findFailingMessage(
  prisma: PrismaClient,
  accountId: string,
  appId: string,
) {
  const outage = await prisma.outage.findFirst({
    where: {
      app: { id: appId, accountId, pausedByOwnerAt: null },
      endedAt: null,
    },
    include: { app: { include: { account: true } } },
  });
  if (!outage?.waitsFrom) return null;
  const sent = await prisma.message.findUnique({
    where: { id: outageMessageId("failing", outage) },
  });
  const dueAt = failingMessageDueAt(outage.app, outage.waitsFrom);
  const { startsAgainAt } = await countEmails(prisma, accountId, dueAt);
  return {
    dueAt,
    sentAt: sent?.createdAt ?? null,
    /** Whether it goes out, or went out, by email and not only in the product. */
    isEmailed: sent
      ? sent.outcome === "emailed"
      : outage.app.account.hasRealInbox && startsAgainAt === null,
  };
}

/** The account's messages, the newest first, how many there are, and when the next one can be emailed. */
export async function findMessages(
  prisma: PrismaClient,
  accountId: string,
  atMost = 100,
) {
  const [messages, total, { startsAgainAt }] = await Promise.all([
    prisma.message.findMany({
      where: { accountId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: atMost,
      select: {
        id: true,
        kind: true,
        subject: true,
        body: true,
        createdAt: true,
        outcome: true,
        refusal: true,
        app: { select: { id: true, name: true } },
      },
    }),
    prisma.message.count({ where: { accountId } }),
    countEmails(prisma, accountId),
  ]);
  /** Set while the limit of emails is reached. */
  return { messages, total, emailsStartAgainAt: startsAgainAt };
}

/** The emails of the account since the first one of the 24 hours that are running now. */
export async function countEmails(
  db: Prisma.TransactionClient,
  accountId: string,
  now = new Date(),
) {
  // One that Resend has not answered for yet may have gone out.
  const emails = await db.message.findMany({
    where: { accountId, OR: [{ outcome: "emailed" }, { outcome: null }] },
    orderBy: { createdAt: "asc" },
    select: { createdAt: true },
  });
  const lastsMs = rules.emailCountStartsAgainAfterSeconds * 1000;
  let endsAt = 0;
  let count = 0;
  for (const at of [...emails.map(({ createdAt }) => createdAt), now]) {
    if (Number(at) >= endsAt) {
      endsAt = Number(at) + lastsMs;
      count = 0;
    }
    count += 1;
  }
  count -= 1;
  return {
    count,
    startsAgainAt: count >= rules.emailsPerAccount ? new Date(endsAt) : null,
  };
}
