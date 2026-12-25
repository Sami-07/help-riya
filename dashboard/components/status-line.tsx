"use client";

import type { findStatusLine } from "database/home";
import { cn } from "cn";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useContext, useEffect, useState } from "react";
import { count } from "@/lib/count";
import { keepNewest } from "@/lib/keep-newest";
import { IsReachable } from "./keep-reading";
import { IsCurrent } from "./last-good";

const DOTS = {
  trouble: "bg-trouble",
  warn: "bg-warn",
  good: "bg-good-dot",
};

type Line = Awaited<ReturnType<typeof findStatusLine>>;

/** What Home's big sentence says, on every page but Home. Without a new read it goes away, because it may not be true any more. */
export function StatusLine({ status }: { status: Promise<Line | null> }) {
  const [line, setLine] = useState<Line | null>(null);
  const [read] = useState(() => keepNewest(setLine));
  // `use` would hold back every new read of the page until this one has come.
  useEffect(() => {
    void read(status);
  }, [read, status]);
  const isHome = usePathname() === "/";
  const isCurrent = useContext(IsCurrent);
  const isReachable = useContext(IsReachable);
  if (!line || isHome || !isCurrent || isReachable === false) return null;
  const { tone, text, events } = line;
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
