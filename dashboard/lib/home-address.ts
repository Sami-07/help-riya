import { z } from "zod";
import { SHOWN_AT_A_TIME } from "./events-address";

// Whatever in the address cannot be read is left out.
const address = z.object({
  outage: z.uuid().optional().catch(undefined),
  event: z.uuid().optional().catch(undefined),
  show: z.coerce
    .number()
    .int()
    .positive()
    .max(1_000_000)
    .catch(SHOWN_AT_A_TIME),
});

export const readHomeAddress = (params: unknown) => address.parse(params);

/** Home with the panel of an outage, or with the panel of an event, which closes to the outage if there is one. */
export function homeHref({
  outage,
  event,
  show,
}: {
  outage?: string | undefined;
  event?: string | null | undefined;
  show?: number;
} = {}) {
  const params = new URLSearchParams();
  if (outage) params.set("outage", outage);
  if (outage && show && show !== SHOWN_AT_A_TIME)
    params.set("show", String(show));
  if (event) params.set("event", event);
  const query = params.toString();
  return query ? `/?${query}` : "/";
}
