"use client";

// PROTOTYPE, to be thrown away. Four layouts of what Riya sees the morning after an outage,
// switchable with ?variant=A|B|C|D, in six states switchable with ?scenario=. D was chosen: B with the top of A.
import { useEffect, useMemo } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { buildNight, SCENARIOS, type ScenarioKey } from "@/lib/night";
import { NightProvider, useNav, useNight } from "./store";
import { VariantA } from "./variant-a";
import { VariantB } from "./variant-b";
import { VariantC } from "./variant-c";

const VARIANTS = [
  { key: "A", name: "The briefing" },
  { key: "B", name: "The board" },
  { key: "C", name: "The inbox" },
  { key: "D", name: "B's board, A's top" },
];

export function Prototype() {
  const nav = useNav();
  const variant = VARIANTS.find((v) => v.key === nav.get("variant")) ?? VARIANTS[0];
  const scenario: ScenarioKey = SCENARIOS.find((s) => s.key === nav.get("scenario"))?.key ?? "recovered";
  const night = useMemo(() => buildNight(scenario), [scenario]);
  return (
    <NightProvider key={scenario} initial={night}>
      <div className="pb-24">
        {variant?.key === "B" ? <VariantB /> : variant?.key === "C" ? <VariantC /> : variant?.key === "D" ? <VariantB briefing /> : <VariantA />}
      </div>
      {process.env.NODE_ENV !== "production" && <Bar variant={variant?.key ?? "A"} scenario={scenario} />}
    </NightProvider>
  );
}

function Bar({ variant, scenario }: { variant: string; scenario: ScenarioKey }) {
  const nav = useNav();
  const { night, act } = useNight();
  const index = VARIANTS.findIndex((v) => v.key === variant);
  const current = VARIANTS[index];
  const failing = night.outages.find((o) => o.end === undefined);

  const to = (step: number) => {
    const next = VARIANTS[(index + step + VARIANTS.length) % VARIANTS.length];
    nav.go({ variant: next?.key ?? "A", scenario }, "base");
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = document.activeElement;
      if (el instanceof HTMLElement && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName))) return;
      if (e.key === "ArrowLeft") to(-1);
      if (e.key === "ArrowRight") to(1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <div className="fixed inset-x-0 bottom-3 z-[60] flex justify-center px-2">
      <div className="flex max-w-full flex-wrap items-center justify-center gap-x-3 gap-y-1 rounded-2xl bg-black px-3 py-2 font-mono text-xs text-white shadow-xl ring-2 ring-yellow-300">
        <span className="rounded bg-yellow-300 px-1.5 py-0.5 font-semibold text-black">PROTOTYPE</span>
        <span className="flex items-center gap-1">
          <button type="button" aria-label="Previous layout" className="rounded p-1 hover:bg-white/15" onClick={() => to(-1)}>
            <ChevronLeft className="size-4" />
          </button>
          <span className="min-w-44 text-center">
            {current?.key} ({current?.name})
          </span>
          <button type="button" aria-label="Next layout" className="rounded p-1 hover:bg-white/15" onClick={() => to(1)}>
            <ChevronRight className="size-4" />
          </button>
        </span>
        <label className="flex items-center gap-1.5">
          <span className="text-white/60">state</span>
          <select
            className="rounded bg-white/10 px-1.5 py-1 text-white [&>option]:text-black"
            value={scenario}
            onChange={(e) => nav.go({ variant, scenario: e.target.value }, "base")}
          >
            {SCENARIOS.map((s) => (
              <option key={s.key} value={s.key}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        {failing && (
          <button type="button" className="rounded bg-white/15 px-2 py-1 hover:bg-white/25" onClick={() => act({ type: "comeBack", appId: failing.appId })}>
            Make the app answer again
          </button>
        )}
      </div>
    </div>
  );
}
