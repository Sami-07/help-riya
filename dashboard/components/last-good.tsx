"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import { when } from "@/lib/time";
import { IsReachable } from "./keep-reading";

/** Whether the last try to read what is around here worked. */
export const IsCurrent = createContext(true);

type Good = { children: ReactNode; readAt: Date; timeZone: string | null };

/** Without a good read it shows the last one, and in the frame says since when. A page that never had any shows `orElse`, or goes to the error page. */
export function LastGood({
  good,
  orElse,
}: {
  good?: Good;
  orElse?: ReactNode;
}) {
  const [last, setLast] = useState(good);
  if (good && good !== last) setLast(good);
  // Kept too: the next read may fail in another way.
  const [firstWords] = useState(orElse);
  const isReachable = useContext(IsReachable);
  if (!last && firstWords) return firstWords;
  if (!last) throw new Error("The page could not be read");
  const isStale = isReachable !== undefined && (!good || !isReachable);
  return (
    <>
      {isStale && (
        <p role="status" className="mb-4 text-sm text-muted-foreground">
          Not updated since {when(last.readAt, last.timeZone)}.
        </p>
      )}
      <IsCurrent value={good !== undefined}>{last.children}</IsCurrent>
    </>
  );
}
