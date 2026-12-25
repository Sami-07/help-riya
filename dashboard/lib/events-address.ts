import type { EventFilters } from "database/events";
import { z } from "zod";

export const SHOWN_AT_A_TIME = 50;
const SHOWN_AT_FIRST = 100;
export const MORE_AT_A_TIME = 200;

// Whatever in the address cannot be read is left out.
const address = z.object({
  state: z
    .enum(["stuck", "waiting", "delivered", "not_sent"])
    .optional()
    .catch(undefined),
  app: z.uuid().optional().catch(undefined),
  sender: z.uuid().optional().catch(undefined),
  batch: z.uuid().optional().catch(undefined),
  olderThan: z.uuid().optional().catch(undefined),
  outage: z.uuid().optional().catch(undefined),
  search: z.string().min(1).optional().catch(undefined),
  event: z.uuid().optional().catch(undefined),
  show: z.coerce.number().int().positive().catch(SHOWN_AT_FIRST),
});

export type EventsAddress = z.infer<typeof address>;

export const readEventsAddress = (params: unknown) => address.parse(params);

export const filtersOf = ({
  state,
  app,
  sender,
  batch,
  outage,
  search,
}: EventsAddress): EventFilters => ({
  state,
  appId: app,
  senderId: sender,
  testBatchId: batch,
  outageId: outage,
  search,
});

/** The Events page with these filters, for example `{ state: "stuck", app: app.id }`. */
export function eventsHref({
  show,
  ...filters
}: { [Key in keyof EventsAddress]?: EventsAddress[Key] | undefined }) {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(filters))
    if (value) params.set(name, value);
  if (show && show !== SHOWN_AT_FIRST) params.set("show", String(show));
  const query = params.toString();
  return query ? `/events?${query}` : "/events";
}
