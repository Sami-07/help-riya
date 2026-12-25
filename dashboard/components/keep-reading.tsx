"use client";

import { useRouter } from "next/navigation";
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useTransition,
  type ReactNode,
} from "react";

const EVERY_MS = 5_000;

/** Whether the last try reached the dashboard at all. Empty outside `KeepReading`. */
export const IsReachable = createContext<boolean | undefined>(undefined);

const PagesOnTheWay = createContext({ current: 0 });

/** While she waits for another page, the open one is not read again: that would start a slow search a second time. */
export function useHoldReading(isWaiting: boolean) {
  const pagesRef = useContext(PagesOnTheWay);
  useEffect(() => {
    if (!isWaiting) return;
    pagesRef.current += 1;
    return () => {
      pagesRef.current -= 1;
    };
  }, [isWaiting, pagesRef]);
}

/** Reads the data of the open page again every 5 seconds while its tab is visible. A read that fails changes nothing. */
export function KeepReading({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [isReading, startReading] = useTransition();
  const [isReachable, setIsReachable] = useState(true);
  const pagesOnTheWay = useRef(0);
  useEffect(() => {
    if (isReading) return;
    let isOver = false;
    const readAgain = async () => {
      if (document.visibilityState !== "visible") return;
      // Without a connection Next.js would leave the page for the browser's own error page.
      const isThere = await reachDashboard();
      if (isOver) return;
      if (!isThere) {
        setIsReachable(false);
        return;
      }
      if (pagesOnTheWay.current > 0) return;
      // Neither is a first read that is still going on: a slow one would never end.
      if (document.querySelector("[data-loading]")) return;
      startReading(() => {
        router.refresh();
        setIsReachable(true);
      });
    };
    const timer = setInterval(() => void readAgain(), EVERY_MS);
    return () => {
      isOver = true;
      clearInterval(timer);
    };
  }, [isReading, router]);
  return (
    <PagesOnTheWay value={pagesOnTheWay}>
      <IsReachable value={isReachable}>{children}</IsReachable>
    </PagesOnTheWay>
  );
}

async function reachDashboard() {
  try {
    const reply = await fetch("/icon.svg", {
      method: "HEAD",
      cache: "no-store",
      signal: AbortSignal.timeout(EVERY_MS - 1_000),
    });
    return reply.ok;
  } catch {
    return false;
  }
}
