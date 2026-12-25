import { setTimeout as sleep } from "node:timers/promises";
import { lockAccount, receivingUrl } from "./account.ts";
import type { Prisma, PrismaClient, SampleEvent } from "./generated/client.ts";
import { TEST_BATCH_HEADER } from "./host-headers.ts";
import { rules } from "./rules.ts";
import { sampleEvents } from "./sample-events.ts";

// 100 events are sent and counted within 10 seconds, even when no answer comes. The receiver answers within 4.5 seconds,
// so the second 50 go out early enough to get theirs.
const AT_A_TIME = 50;
const NEXT_AFTER_MS = 4_000;
const OVER_AFTER_MS = 9_000;

const RESULT = {
  id: true,
  sample: true,
  sender: { select: { name: true } },
  askedFor: true,
  accepted: true,
  refused: true,
  sentAt: true,
  tookMs: true,
} satisfies Prisma.TestBatchSelect;

/** The account's last send, or the one with this ID, and how many of its events are saved. */
export async function findTestBatch(
  prisma: PrismaClient,
  accountId: string,
  id?: string,
) {
  const batch = await prisma.testBatch.findFirst({
    where: { id, accountId },
    orderBy: [{ sentAt: "desc" }, { id: "desc" }],
    select: RESULT,
  });
  if (!batch) return null;
  // An event can be saved and still count as refused: when its answer came too late, or not at all.
  const saved = await prisma.event.count({ where: { testBatchId: batch.id } });
  if (batch.tookMs !== null) return { ...batch, saved, unfinished: null };
  const sentFor = Date.now() - batch.sentAt.getTime();
  return {
    ...batch,
    saved,
    unfinished: {
      isStopped: sentFor > rules.testSendStoppedAfterSeconds * 1_000,
    },
  };
}

/** The apps that the events of each sender go to, the same ones that the receiver saves a delivery for. */
export async function findAppsReached(prisma: PrismaClient, accountId: string) {
  const routes = await prisma.route.findMany({
    where: { isOn: true, sender: { accountId } },
    orderBy: { appId: "asc" },
    select: {
      senderId: true,
      app: { select: { id: true, name: true, kind: true } },
    },
  });
  return routes.map(({ senderId, app }) => ({ senderId, ...app }));
}

/**
 * One press of Send: posts the sample events to the sender's receiving URL and counts the answers. When the sender's
 * events go to other apps than the owner was told, it sends nothing and returns null.
 */
export async function sendSamples(
  prisma: PrismaClient,
  receiverUrl: string,
  accountId: string,
  {
    batchId,
    senderId,
    sample,
    count,
    appIds,
  }: {
    batchId: string;
    senderId: string;
    sample: SampleEvent;
    count: 1 | 10 | 100;
    appIds: string[];
  },
) {
  const { kind, write } = sampleEvents[sample];
  const sender = await prisma.sender.findUniqueOrThrow({
    where: { id: senderId, accountId, kind },
  });
  const firstTurn = await prisma.$transaction(async (tx) => {
    // Two presses at once would take the same orders, and no app is ticked in between.
    await lockAccount(tx, accountId);
    const reached = await tx.route.findMany({
      where: { senderId, isOn: true },
      select: { appId: true },
    });
    if (
      reached.length !== appIds.length ||
      reached.some(({ appId }) => !appIds.includes(appId))
    )
      return null;
    // The next press goes on with the next customer.
    const before = await tx.testBatch.aggregate({
      where: { senderId, sample },
      _sum: { askedFor: true },
    });
    await tx.testBatch.create({
      data: {
        id: batchId,
        accountId,
        senderId,
        sample,
        askedFor: count,
        sentAt: new Date(),
      },
    });
    return before._sum.askedFor ?? 0;
  });
  if (firstTurn === null) return null;

  const url = receivingUrl(receiverUrl, sender);
  const startedAt = performance.now();
  const deadline = AbortSignal.timeout(OVER_AFTER_MS);
  const answers: Promise<void>[] = [];
  let sent = 0;
  let accepted = 0;
  const sendInTurn = async () => {
    while (sent < count) {
      const { headers, body } = write(firstTurn + sent);
      sent += 1;
      const named = { ...headers, [TEST_BATCH_HEADER]: batchId };
      const answer = isAccepted(url, named, body, deadline).then((isIn) => {
        if (isIn) accepted += 1;
      });
      answers.push(answer);
      await Promise.race([
        answer,
        sleep(NEXT_AFTER_MS, undefined, { ref: false }),
      ]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(count, AT_A_TIME) }, sendInTurn),
  );
  await Promise.all(answers);
  return prisma.testBatch.update({
    where: { id: batchId },
    data: {
      accepted,
      refused: count - accepted,
      tookMs: Math.round(performance.now() - startedAt),
    },
    select: RESULT,
  });
}

/** Without a success from the receiver, as a sender sees it, the event was refused. */
async function isAccepted(
  url: string,
  headers: Record<string, string>,
  body: object,
  deadline: AbortSignal,
) {
  try {
    const reply = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: deadline,
    });
    await reply.arrayBuffer();
    return reply.ok;
  } catch (error) {
    console.error("A sample event got no answer:", error);
    return false;
  }
}
