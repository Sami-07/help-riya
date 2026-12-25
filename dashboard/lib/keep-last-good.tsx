import { SlowSearch } from "database/events";
import { unstable_rethrow } from "next/navigation";
import type { ReactNode } from "react";
import { LastGood } from "@/components/last-good";
import { Message } from "@/components/message";
import { getAccount } from "./account";

/**
 * Wrap whatever is read again every 5 seconds: when a read fails, it stays as it was. One that shows something else for
 * another address needs `keyOf`, or the last one would stand there as if it belonged to the new address. `orElse` stands
 * there when there is no last one, in place of the error page.
 */
export function keepLastGood<Props>(
  render: (props: Props) => Promise<ReactNode>,
  {
    keyOf,
    orElse,
  }: { keyOf?: (props: Props) => string; orElse?: ReactNode } = {},
) {
  return async function KeepLastGood(props: Props) {
    const address = keyOf?.(props);
    try {
      const readAt = new Date();
      const children = await render(props);
      const { timeZone } = await getAccount();
      return (
        <LastGood address={address} good={{ children, readAt, timeZone }} />
      );
    } catch (error) {
      unstable_rethrow(error);
      if (error instanceof SlowSearch)
        return (
          <LastGood
            address={address}
            orElse={
              <Message>
                <span className="text-trouble">{error.message}</span>
              </Message>
            }
          />
        );
      console.error("A page could not be read:", error);
      return <LastGood address={address} orElse={orElse} />;
    }
  };
}
