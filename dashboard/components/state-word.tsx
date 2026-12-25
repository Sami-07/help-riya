import type { DeliveryState } from "database/client";
import { cn } from "cn";
import { Spinner } from "@/components/ui/spinner";

export const stateWords: Record<DeliveryState, string> = {
  stuck: "Stuck",
  waiting: "Waiting",
  delivered: "Delivered",
  not_sent: "Not sent",
};

const looks: Record<DeliveryState, { text: string; dot: string }> = {
  stuck: { text: "text-trouble font-medium", dot: "bg-trouble" },
  waiting: { text: "text-warn", dot: "bg-warn" },
  delivered: { text: "text-foreground", dot: "bg-good-dot" },
  not_sent: { text: "text-muted-foreground", dot: "bg-muted-foreground" },
};

export function StateWord({
  state,
  isSendingAgain = false,
}: {
  state: DeliveryState;
  isSendingAgain?: boolean;
}) {
  const { text, dot } = looks[state];
  return (
    <span
      className={cn("inline-flex items-center gap-1.5 whitespace-nowrap", text)}
    >
      {isSendingAgain ? (
        <Spinner aria-hidden className="size-3" />
      ) : (
        <span className={cn("size-2 shrink-0 rounded-full", dot)} />
      )}
      {isSendingAgain ? "Sending again" : stateWords[state]}
    </span>
  );
}
