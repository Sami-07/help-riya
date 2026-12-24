"use client";

import { createContext, useContext, useMemo, useReducer, type ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { comeBack, land, patchApp, resend, setPaused, tryNow, type Night } from "@/lib/night";

type Action =
  | { type: "resend" | "land"; ids: string[]; appId: string }
  | { type: "tryNow" | "comeBack" | "pause" | "resume"; appId: string }
  | { type: "link"; appId: string; repo: string }
  | { type: "wait"; appId: string; minutes: number };

function reduce(n: Night, a: Action): Night {
  switch (a.type) {
    case "resend":
      return resend(n, a.ids, a.appId);
    case "land":
      return land(n, a.ids, a.appId);
    case "tryNow":
      return tryNow(n, a.appId);
    case "comeBack":
      return comeBack(n, a.appId);
    case "pause":
      return setPaused(n, a.appId, true);
    case "resume":
      return setPaused(n, a.appId, false);
    case "link":
      return patchApp(n, a.appId, { repo: a.repo });
    case "wait":
      return patchApp(n, a.appId, { waitMinutes: a.minutes });
  }
}

type Store = { night: Night; act: (a: Action) => void; resendNow: (ids: string[], appId: string) => void };
const Ctx = createContext<Store | null>(null);

export function NightProvider({ initial, children }: { initial: Night; children: ReactNode }) {
  const [night, act] = useReducer(reduce, initial);
  const store = useMemo<Store>(
    () => ({
      night,
      act,
      resendNow: (ids, appId) => {
        act({ type: "resend", ids, appId });
        setTimeout(() => act({ type: "land", ids, appId }), 1400);
      },
    }),
    [night],
  );
  return <Ctx.Provider value={store}>{children}</Ctx.Provider>;
}

export function useNight() {
  const store = useContext(Ctx);
  if (!store) throw new Error("useNight needs NightProvider");
  return store;
}

const KEPT = ["variant", "scenario"];

export function useNav() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const href = (set: Record<string, string | null>, keep: "base" | "all" = "base") => {
    const next = new URLSearchParams();
    params.forEach((value, key) => {
      if (keep === "all" || KEPT.includes(key)) next.set(key, value);
    });
    for (const [key, value] of Object.entries(set)) {
      if (value === null) next.delete(key);
      else next.set(key, value);
    }
    return `${pathname}?${next.toString()}`;
  };
  return {
    get: (key: string) => params.get(key),
    href,
    go: (set: Record<string, string | null>, keep: "base" | "all" = "base") => router.push(href(set, keep), { scroll: keep === "base" }),
    replace: (set: Record<string, string | null>, keep: "base" | "all" = "base") => router.replace(href(set, keep), { scroll: false }),
  };
}
