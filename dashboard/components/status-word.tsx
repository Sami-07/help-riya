import { cn } from "cn";
import { Spinner } from "@/components/ui/spinner";

const LOOKS = {
  Working: { dot: "bg-(--good-dot)", text: "" },
  "Sending again": { dot: undefined, text: "text-warn" },
  Failing: { dot: "bg-warn", text: "text-warn" },
  "Stopped trying": { dot: "bg-trouble", text: "text-trouble" },
  "Paused by you": { dot: "bg-trouble", text: "text-trouble" },
  Off: { dot: "bg-muted-foreground", text: "text-muted-foreground" },
};

export type Status = keyof typeof LOOKS;

export function StatusWord({ status }: { status: Status }) {
  const { dot, text } = LOOKS[status];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-2 font-medium whitespace-nowrap",
        text,
      )}
    >
      {dot ? (
        <span className={cn("size-2 shrink-0 rounded-full", dot)} />
      ) : (
        <Spinner aria-hidden className="size-3.5" />
      )}
      {status}
    </span>
  );
}
