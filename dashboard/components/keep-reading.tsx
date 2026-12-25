"use client";

import { useRouter } from "next/navigation";
import { useEffect, useTransition } from "react";

const EVERY_MS = 5_000;

/** Reads the data of the open page again every 5 seconds while its tab is visible. */
export function KeepReading() {
  const router = useRouter();
  const [isReading, startReading] = useTransition();
  useEffect(() => {
    if (isReading) return;
    const timer = setInterval(() => {
      // Without a connection Next.js would leave the page for the browser's own error page.
      if (document.visibilityState !== "visible" || !navigator.onLine) return;
      startReading(() => {
        router.refresh();
      });
    }, EVERY_MS);
    return () => {
      clearInterval(timer);
    };
  }, [isReading, router]);
  return null;
}
