import { setTimeout as sleep } from "node:timers/promises";
import type { createPrisma, openPool } from "database/client";
import { searchable, textOf } from "database/event-text";

const LOOK_EVERY_MS = 5_000;
const SAVE_WITHIN_MS = 60_000;

/**
 * Saves for search what is not saved yet: the rest of long texts, and all events from before there was a search. The
 * newest first. One at a time, because a long text keeps Postgres busy for a second or more, and the sends need it too.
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
        select: {
          id: true,
          headers: true,
          body: true,
          sender: { select: { kind: true } },
        },
      });
      id = event?.id;
      if (event) {
        const text = textOf(event);
        // Prisma would give up after the 5 seconds of the pool.
        const query = {
          text: `update "Event" set "bodyText" = $1, "isTextFiled" = true where id = $2`,
          values: [text && searchable(text), id],
          query_timeout: SAVE_WITHIN_MS,
        };
        await pool.query(query);
      }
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
