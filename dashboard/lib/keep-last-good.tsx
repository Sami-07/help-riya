import { unstable_rethrow } from "next/navigation";
import type { ReactNode } from "react";
import { LastGood } from "@/components/last-good";
import { getAccount } from "./account";

/** Wrap every page that is read again every 5 seconds: when a read fails, the page stays as it was. */
export function keepLastGood<Props>(
  render: (props: Props) => Promise<ReactNode>,
) {
  return async function KeepLastGood(props: Props) {
    try {
      const readAt = new Date();
      const children = await render(props);
      const { timeZone } = await getAccount();
      return <LastGood good={{ children, readAt, timeZone }} />;
    } catch (error) {
      unstable_rethrow(error);
      console.error("A page could not be read:", error);
      return <LastGood />;
    }
  };
}
