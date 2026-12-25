import { withTitles } from "./events.ts";
import type { PrismaClient } from "./generated/client.ts";
import { tellMessage } from "./outage-message.ts";
import { countStillStuck, findOutage } from "./outage.ts";
import { fromTo, clock, howLong, replyInWords } from "./words.ts";

/** An outage of the account as its panel shows it, with the first of the events that waited in it, the oldest first. */
export async function findOutagePanel(
  prisma: PrismaClient,
  accountId: string,
  outageId: string,
  timeZone: string | null,
  eventsAtMost: number,
) {
  const outage = await findOutage(prisma, accountId, outageId, eventsAtMost);
  if (!outage) return null;
  const { app, startedAt, recoveredAt, lastReply } = outage;
  const [message, stillStuck, events] = await Promise.all([
    tellMessage(prisma, outage, timeZone),
    countStillStuck(prisma, outageId),
    withTitles(prisma, outage.events),
  ]);
  return {
    id: outage.id,
    app,
    startedAt,
    recoveredAt,
    endedAt: outage.endedAt,
    title: `${app.name}: ${recoveredAt ? fromTo(startedAt, recoveredAt, timeZone) : `${clock(startedAt, timeZone)} to now`}`,
    summary: `${app.name} ${recoveredAt ? `failed for ${howLong(outage.lastedMs)}` : "is failing"}.`,
    /** Whether a message was emailed, or why not. */
    message,
    /** How many events waited, and what became of them in this outage. */
    waited: outage.waited,
    delivered: outage.delivered,
    stuck: outage.stuck,
    waiting: outage.waiting,
    /** How many of the Stuck ones still are. */
    stillStuck,
    customers: outage.customers,
    lastReply: lastReply && replyInWords(lastReply),
    steps: outage.steps,
    events,
  };
}
