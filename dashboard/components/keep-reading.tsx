"use client";

import { useRouter } from "next/navigation";
import {
  createContext,
  useEffect,
  useState,
  useTransition,
  type ReactNode,
} from "react";

const EVERY_MS = 5_000;

/** Whether the last try reached the dashboard at all. Empty outside `KeepReading`. */
export const IsReachable = createContext<boolean | undefined>(undefined);

/** Reads the data of the open page again every 5 seconds while its tab is visible. A read that fails changes nothing. */
export function KeepReading({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [isReading, startReading] = useTransition();
  const [isReachable, setIsReachable] = useState(true);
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
  return <IsReachable value={isReachable}>{children}</IsReachable>;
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
