import { cn } from "cn";
import { Spinner } from "@/components/ui/spinner";

const LOOKS = {
  Working: { dot: "bg-(--good-dot)", text: "" },
  "Sending again": { dot: undefined, text: "text-warn" },
  "Trying again": { dot: undefined, text: "text-warn" },
  Stuck: { dot: "bg-trouble", text: "text-trouble" },
  Paused: { dot: "bg-trouble", text: "text-trouble" },
  Recovered: { dot: "bg-good-dot", text: "text-good" },
  Ended: { dot: "bg-muted-foreground", text: "text-muted-foreground" },
  Failing: { dot: "bg-warn", text: "text-warn" },
  "Stopped trying": { dot: "bg-trouble", text: "text-trouble" },
  "Paused by you": { dot: "bg-trouble", text: "text-trouble" },
  Off: { dot: "bg-muted-foreground", text: "text-muted-foreground" },
};

export type Status = keyof typeof LOOKS;

export function StatusWord({ status }: { status: Status }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-2 font-medium whitespace-nowrap",
        LOOKS[status].text,
      )}
    >
      <StatusDot status={status} />
      {status}
    </span>
  );
}

export function StatusDot({
  status,
  className,
}: {
  status: Status;
  className?: string;
}) {
  const { dot } = LOOKS[status];
  return dot ? (
    <span className={cn("size-2 shrink-0 rounded-full", dot, className)} />
  ) : (
    <Spinner aria-hidden className="size-3.5" />
  );
}
