import { setTimeout as sleep } from "node:timers/promises";
import type { createPrisma, openPool, SenderKind } from "database/client";
import { searchableOf } from "database/event-text";

const LOOK_EVERY_MS = 5_000;
const FILE_WITHIN_MS = 20_000;

/**
 * Puts in the index of the search what is not there yet: long texts, and all events from before there was a search. Until
 * then a search reads those one by one. The newest first. One at a time, because a long text keeps Postgres busy for a
 * second or more, and the sends need it too.
 */
export async function fileTexts(
  prisma: ReturnType<typeof createPrisma>,
  pool: ReturnType<typeof openPool>,
  stopping: AbortSignal,
) {
  let failed: string[] = [];
  while (!stopping.aborted) {
    let id: string | undefined;
    try {
      const event = await prisma.event.findFirst({
        where: { isTextFiled: false, id: { notIn: failed } },
        orderBy: { id: "desc" },
        select: { id: true, isTextReady: true },
      });
      id = event?.id;
      if (event) await file(pool, event);
    } catch (error) {
      console.error("The text of an event was not filed, trying again:", error);
      // It must not hold up the others.
      if (id) failed.push(id);
    }
    if (id) continue;
    failed = [];
    await sleep(LOOK_EVERY_MS, undefined, { ref: false });
  }
}

async function file(
  pool: ReturnType<typeof openPool>,
  { id, isTextReady }: { id: string; isTextReady: boolean },
) {
  // The pool would give up after 5 seconds.
  const slowly = (text: string, values: (string | null)[]) => ({
    text,
    values,
    query_timeout: FILE_WITHIN_MS,
  });
  if (isTextReady) {
    await pool.query(
      slowly(`update "Event" set "isTextFiled" = true where id = $1`, [id]),
    );
    return;
  }
  const { rows } = await pool.query<{
    headers: [string, string][];
    body: Uint8Array;
    kind: SenderKind;
  }>(
    slowly(
      `select headers, body, kind from "Event" event join "Sender" sender on sender.id = "senderId" where event.id = $1`,
      [id],
    ),
  );
  for (const { headers, body, kind } of rows)
    await pool.query(
      slowly(
        `update "Event" set "bodyText" = $2, "isTextReady" = true, "isTextFiled" = true where id = $1`,
        [id, searchableOf({ headers, body, sender: { kind } })],
      ),
    );
}
