import type { listReceipts } from "database/test-app";

export function WhatCameIn({
  total,
  newest,
}: Awaited<ReturnType<typeof listReceipts>>) {
  return (
    <section>
      <h2 className="mb-3 text-base font-semibold">What came in</h2>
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
      {total > newest.length && (
        <p className="mt-2 text-sm text-muted-foreground">
          The newest {newest.length} of {total} events.
        </p>
      )}
    </section>
  );
}

const times = (number: number) =>
  `${String(number)} ${number === 1 ? "time" : "times"}`;
