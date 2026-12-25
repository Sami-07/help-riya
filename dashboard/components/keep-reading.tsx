"use client";

import { useRouter } from "next/navigation";
import { useEffect, useTransition } from "react";

const EVERY_MS = 5_000;

/** Reads the data of the open page again every 5 seconds while its tab is visible. A read that fails changes nothing. */
export function KeepReading() {
  const router = useRouter();
  const [isReading, startReading] = useTransition();
  useEffect(() => {
    if (isReading) return;
    let isOver = false;
    const readAgain = async () => {
      if (document.visibilityState !== "visible") return;
      // Without a connection Next.js would leave the page for the browser's own error page.
      if (!(await isReachable()) || isOver) return;
      startReading(() => {
        router.refresh();
      });
    };
    const timer = setInterval(() => void readAgain(), EVERY_MS);
    return () => {
      isOver = true;
      clearInterval(timer);
    };
  }, [isReading, router]);
  return null;
}

async function isReachable() {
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
