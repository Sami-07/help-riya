import { SlowSearch } from "database/events";
import { unstable_rethrow } from "next/navigation";
import type { ReactNode } from "react";
import { LastGood } from "@/components/last-good";
import { Message } from "@/components/message";
import { getAccount } from "./account";

/**
 * Wrap every page that is read again every 5 seconds: when a read fails, the page stays as it was. A page that shows
 * something else for another address needs `keyOf`, or the last one would stay under the new address.
 */
export function keepLastGood<Props>(
  render: (props: Props) => Promise<ReactNode>,
  keyOf?: (props: Props) => Promise<string>,
) {
  return async function KeepLastGood(props: Props) {
    const key = await keyOf?.(props);
    try {
      const readAt = new Date();
      const children = await render(props);
      const { timeZone } = await getAccount();
      return <LastGood key={key} good={{ children, readAt, timeZone }} />;
    } catch (error) {
      unstable_rethrow(error);
      if (error instanceof SlowSearch)
        return (
          <LastGood
            key={key}
            orElse={
              <Message>
                <span className="text-trouble">{error.message}</span>
              </Message>
            }
          />
        );
      console.error("A page could not be read:", error);
      return <LastGood key={key} />;
    }
  };
}
