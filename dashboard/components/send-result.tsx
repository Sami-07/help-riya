import type { findTestBatch } from "database/test-batch";
import { cn } from "cn";
import Link from "next/link";
import { count } from "@/lib/count";
import { eventsHref } from "@/lib/events-address";
import { when } from "@/lib/when";
import { LinkSpinner } from "./link-spinner";

export type Batch = NonNullable<Awaited<ReturnType<typeof findTestBatch>>>;

export function SendResult({
  batch,
  name,
  timeZone,
}: {
  batch: Batch;
  name: string | undefined;
  timeZone: string;
}) {
  const { id, askedFor, sentAt, sender, saved, unfinished } = batch;
  const refused = batch.refused ?? 0;
  const seconds = Math.max((batch.tookMs ?? 0) / 1000, 0.1).toFixed(1);
  return (
    <div role="status" className="space-y-1 text-sm">
      {unfinished ? (
        <p>
          {unfinished.isStopped ? "Stopped at" : "Sending\u2026"} {saved} of{" "}
          {count(askedFor, "event")}.
        </p>
      ) : (
        <p>
          Sent {count(askedFor, "event")} in {seconds} seconds.{" "}
          {batch.accepted ?? 0} accepted,{" "}
          <span className={cn(refused > 0 && "text-trouble")}>
            {refused} refused
          </span>
          .
        </p>
      )}
      <p className="break-words text-muted-foreground">
        {name}, from {sender.name},{" "}
        <span className="font-mono text-xs">{when(sentAt, timeZone)}</span>
      </p>
      {saved > 0 && (
        <Link
          href={eventsHref({ batch: id, show: 100 })}
          prefetch={false}
          className="inline-flex items-center gap-1.5 underline underline-offset-4"
        >
          {saved === 1
            ? "See this event"
            : `See these ${count(saved, "event")}`}
          <LinkSpinner />
        </Link>
      )}
    </div>
  );
}
