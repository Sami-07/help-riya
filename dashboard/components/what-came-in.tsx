import { rules } from "database/rules";
import type { listReceipts } from "database/test-app";
import { ShowOlder } from "@/components/show-older";

export function WhatCameIn({
  appId,
  total,
  newest,
}: { appId: string } & Awaited<ReturnType<typeof listReceipts>>) {
  return (
    <section className="space-y-3">
      <h2 className="text-sm font-semibold">What came in</h2>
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
      <ShowOlder
        href={`/apps/${appId}`}
        shown={newest.length}
        total={total}
        atMost={rules.testAppLinesAtMost}
      />
    </section>
  );
}

const times = (number: number) =>
  `${String(number)} ${number === 1 ? "time" : "times"}`;
