import type { listReceipts } from "database/test-app";
import Link from "next/link";
import { LinkSpinner } from "@/components/link-spinner";
import { buttonVariants } from "@/components/ui/button";

export const SHOWN_AT_A_TIME = 100;

export function WhatCameIn({
  appId,
  total,
  newest,
}: { appId: string } & Awaited<ReturnType<typeof listReceipts>>) {
  const left = total - newest.length;
  return (
    <section className="space-y-3">
      <h2 className="text-base font-semibold">What came in</h2>
      <ul className="divide-y rounded-lg border text-sm">
        {newest.map(({ eventId, timesReceived }) => (
          <li key={eventId} className="px-3 py-3 text-muted-foreground">
            <span className="font-mono text-xs break-all text-foreground">
              {eventId}
            </span>{" "}
            came in {times(timesReceived)}, acted on 1 time
          </li>
        ))}
        {total === 0 && (
          <li className="px-3 py-3 text-muted-foreground">
            Nothing yet. Events sent to its senders show here.
          </li>
        )}
      </ul>
      {left > 0 && (
        <Link
          href={`/apps/${appId}?show=${String(newest.length + SHOWN_AT_A_TIME)}`}
          prefetch={false}
          scroll={false}
          className={buttonVariants({ variant: "outline" })}
        >
          {left > SHOWN_AT_A_TIME
            ? `Show ${String(SHOWN_AT_A_TIME)} older of the ${left.toLocaleString("en-IN")} left`
            : `Show the ${String(left)} older`}
          <LinkSpinner />
        </Link>
      )}
    </section>
  );
}

const times = (number: number) =>
  `${String(number)} ${number === 1 ? "time" : "times"}`;
