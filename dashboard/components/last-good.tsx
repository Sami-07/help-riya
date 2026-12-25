"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import { whatToShow } from "@/lib/last-good";
import { when } from "@/lib/time";
import { IsReachable } from "./keep-reading";

/** Whether the last try to read what is around here worked. */
export const IsCurrent = createContext(true);

type Good = { children: ReactNode; readAt: Date; timeZone: string | null };

/**
 * Without a good read it shows the last one of this address, and in the frame says since when. If there is none, it shows
 * `orElse`, or the last one of another address and says so, or goes to the error page.
 */
export function LastGood({
  address,
  good,
  orElse,
}: {
  address?: string;
  good?: Good;
  orElse?: ReactNode;
}) {
  const [last, setLast] = useState(good && { good, address });
  if (good && good !== last?.good) setLast({ good, address });
  // Kept too: the next read may fail in another way.
  const [words, setWords] = useState({ orElse, address });
  if (orElse ? orElse !== words.orElse : address !== words.address)
    setWords({ orElse, address });
  const isReachable = useContext(IsReachable);
  const shown = whatToShow({ good, last, address, words: words.orElse });
  if (!shown) throw new Error("The page could not be read");
  if (!shown.good) return shown.words;
  const { children, readAt, timeZone } = shown.good;
  const isStale = isReachable !== undefined && (!good || !isReachable);
  return (
    <>
      {isStale && (
        <p
          role="status"
          data-stale
          // Once is enough when a page has two of these.
          className="mb-4 text-sm text-muted-foreground [[data-stale]~&]:hidden"
        >
          {shown.isOfThisAddress ? (
            <>Not updated since {when(readAt, timeZone)}.</>
          ) : (
            <span className="text-trouble">
              What you asked for could not be read, so this is still what was
              here before, read at {when(readAt, timeZone)}. Trying again.
            </span>
          )}
        </p>
      )}
      <IsCurrent value={good !== undefined}>{children}</IsCurrent>
    </>
  );
}
