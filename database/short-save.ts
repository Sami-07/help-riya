import type { Prisma, PrismaClient } from "./generated/client.ts";

// A route can be locked for as long as the receiver may take to save an event.
const TRANSACTION = { maxWait: 5_000, timeout: 10_000 };

/**
 * The receiver and the worker wait for the locks taken here. When this program stops or hangs in the middle, Postgres
 * lets go of them soon enough for the receiver to still save its event.
 */
export function inShortSave<Result>(
  prisma: PrismaClient,
  change: (tx: Prisma.TransactionClient) => Promise<Result>,
) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`
      select set_config('idle_in_transaction_session_timeout', '1s', true), set_config('statement_timeout', '3s', true)`;
    return change(tx);
  }, TRANSACTION);
}
