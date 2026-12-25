import { STUCK_LINK } from "database/message";
import { eventsHref } from "./events-address.ts";

/** The parts of a message's text, each with the address that it links to, if it does. */
export const splitAtLinks = (text: string, appId: string) =>
  text.split(STUCK_LINK).map((part, place) => ({
    text: part,
    href:
      place % 2 === 0 ? undefined : eventsHref({ state: "stuck", app: appId }),
  }));
