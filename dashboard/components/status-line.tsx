"use client";

import type { findStatusLine } from "database/home";
import { cn } from "cn";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useContext } from "react";
import { count } from "@/lib/count";
import { IsReachable } from "./keep-reading";
import { IsCurrent } from "./last-good";

const DOTS = {
  trouble: "bg-trouble",
  warn: "bg-warn",
  good: "bg-good-dot",
};

/** What Home's big sentence says, on every page but Home. Without a new read it goes away, because it may not be true any more. */
export function StatusLine({
  tone,
  text,
  events,
}: Awaited<ReturnType<typeof findStatusLine>>) {
  const isHome = usePathname() === "/";
  const isCurrent = useContext(IsCurrent);
  const isReachable = useContext(IsReachable);
  if (isHome || !isCurrent || isReachable === false) return null;
  return (
    <Link
      href="/"
      className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 hover:underline"
    >
      <span className="flex min-w-0 items-center gap-4 font-medium">
        <span className={cn("size-2.5 shrink-0 rounded-full", DOTS[tone])} />
        <span className="min-w-0 break-words">{text}</span>
      </span>
      <span className="text-muted-foreground">
        {count(events, "event")} in the last 24 hours
      </span>
    </Link>
  );
}
