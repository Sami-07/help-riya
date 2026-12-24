"use client";

// PROTOTYPE. What the three looks share: the numbers and the sentences. Each look draws them its own way.
import Link from "next/link";
import { cn } from "cn";
import { Input } from "@/components/ui/input";
import {
  appOf, deliveryTo, emailLine, outageStats, overview, sendersPhrase, storyStats, type App, type Ev, type Line, type Night, type Outage, type SenderName,
} from "@/lib/night";
import { hm, span, when } from "@/lib/time";
import { useNav, useNight } from "../store";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const IST = 330 * 60_000;

export type Tone = "calm" | "failing" | "needs";

export function useHome() {
  const { night } = useNight();
  const nav = useNav();
  const o = overview(night);
  const stuckCount = o.stuckByApp.reduce((n, g) => n + g.events.length, 0);
  const failingApp = o.failing[0] ? appOf(night, o.failing[0].appId) : undefined;
  const handledCount = o.handled.reduce((n, g) => n + g.outages.length, 0);
  const tone: Tone = o.needs > 0 ? "needs" : failingApp ? "failing" : "calm";
  const headline =
    o.needs === 0
      ? failingApp
        ? `${failingApp.name} is failing. You don't need to do anything yet.`
        : "Nothing needs you."
      : o.paused.length === 0
        ? `${stuckCount} event${stuckCount === 1 ? " needs" : "s need"} you.`
        : `${o.needs} things need you.`;
  const sub =
    handledCount === 0 && o.failing.length === 0 && o.needs === 0
      ? `All ${night.events.length} events from the last 24 hours were delivered. No app failed.`
      : handledCount > 0
        ? `${handledCount === 1 ? "One failure" : `${handledCount} failures`} in the last 24 hours ${handledCount === 1 ? "was" : "were"} handled without you.`
        : "Nothing else happened in the last 24 hours.";
  const links = {
    outage: (id: string) => nav.href({ outage: id }, "all"),
    event: (id: string) => nav.href({ ev: id }, "all"),
    stuck: nav.href({ view: "events", state: "stuck" }),
    app: (id: string) => nav.href({ view: "app", id }),
    pair: (appId: string, sender: string) => nav.href({ view: "events", app: appId, sender }),
  };
  return { night, o, tone, headline, sub, links };
}

export function dayScale(now: number) {
  const from = now - DAY;
  const part = (t: number) => Math.min(1, Math.max(0, (t - from) / DAY));
  const pct = (t: number) => `${part(t) * 100}%`;
  const firstHour = Math.ceil((from + IST) / HOUR) * HOUR - IST;
  const hours = Array.from({ length: 24 }, (_, i) => firstHour + i * HOUR).filter((t) => t < now);
  const six = hours.filter((t) => ((t + IST) / HOUR) % 6 === 0 && part(t) > 0.06 && part(t) < 0.84);
  return { pct, hours, six };
}

export const range = (night: Night, o: Outage) => `${when(o.start, night.now)}–${o.end === undefined ? "now" : hm(o.end)}`;

export function pairStats(night: Night, app: App, sender: SenderName) {
  const events = night.events.filter((e) => e.sender === sender && deliveryTo(e, app.id));
  const count = (states: string[]) => events.filter((e) => states.includes(deliveryTo(e, app.id)?.state ?? "")).length;
  const newest = events
    .flatMap((e) => deliveryTo(e, app.id)?.lines ?? [])
    .filter((l) => l.reply)
    .reduce<Line | undefined>((best, l) => (!best || l.at > best.at ? l : best), undefined);
  const gaps = night.outages.filter((x) => x.appId === app.id && night.events.some((e) => e.outageId === x.id && e.sender === sender));
  return { arrived: events.length, delivered: count(["delivered"]), waiting: count(["held", "retrying"]), stuck: count(["stuck"]), newest, gaps };
}

export function stuckCopy(night: Night, app: App, events: Ev[]) {
  const last = events[0] ? deliveryTo(events[0], app.id)?.lines.findLast((l) => l.ok === false) : undefined;
  const told = night.messages.find((m) => m.subject.includes("stuck"));
  return {
    title: `${events.length} event${events.length === 1 ? " is" : "s are"} stuck on the way to ${app.name}.`,
    body: `${events.length === 1 ? "It" : "Each"} failed 5 times while the rest of the app was working, so we stopped trying.${last ? ` Last reply from the app: ${last.reply}.` : ""}`,
    button: `Re-send ${events.length === 1 ? "it" : `all ${events.length}`}`,
    told: told ? `We emailed you about this at ${hm(told.at)}.` : undefined,
  };
}

export function pausedCopy(night: Night, app: App, waiting: number) {
  return {
    title: `You paused ${app.name} at ${when(app.pausedByYouAt ?? night.now, night.now)} and it is still paused.`,
    body: `${waiting} event${waiting === 1 ? " is" : "s are"} waiting. We send it nothing, not even a test, until you press Resume.`,
    button: `Resume and send ${waiting === 1 ? "it" : `all ${waiting}`}`,
  };
}

export function failingCopy(night: Night, outage: Outage) {
  const s = outageStats(night, outage);
  const lastStep = outage.steps.at(-1)?.text;
  return {
    title: emailLine(night, outage),
    body: `${s.waited} event${s.waited === 1 ? " is" : "s are"} waiting: ${sendersPhrase(s.bySender)}. Nothing is lost. When the app answers, we send everything that is waiting, oldest first.`,
    last: `Last reply from the app: ${outage.lastReply}.`,
    pressed: lastStep?.startsWith("You pressed") ? lastStep : undefined,
  };
}

export function handledCopy(night: Night, app: App, outages: Outage[]) {
  const [only] = outages;
  if (outages.length === 1 && only) {
    const one = outageStats(night, only);
    const whose = one.customers === 0 ? "" : one.noEmail === 0 ? ` They belong to ${one.customers} customer${one.customers === 1 ? "" : "s"}.` : ` They belong to at least ${one.customers} customers.`;
    return {
      title: `${app.name} failed every delivery for ${span((only.end ?? night.now) - only.start)}, from ${when(only.start, night.now)} to ${hm(only.end ?? night.now)}.`,
      body: `${one.waited} events waited: ${sendersPhrase(one.bySender)}. ${
        one.stuck === 0 && one.held + one.retrying === 0 ? `All ${one.waited} were delivered once the app answered again.` : `${one.delivered} of ${one.waited} were delivered once the app answered again.`
      }${whose}`,
      foot: `Last reply from the app: ${only.lastReply}. ${emailLine(night, only)}`,
      only,
      rows: [],
    };
  }
  const s = storyStats(night, outages);
  return {
    title: `${app.name} failed ${outages.length} times in the last 24 hours, for ${span(s.downFor)} in total.`,
    body: `${s.waited} events waited. ${s.stuck + s.held === 0 ? "Every one was delivered" : `${s.delivered} were delivered`} once the app answered again. They belong to ${s.customers} customers. No email was sent, because no failure lasted your ${app.waitMinutes} minutes.`,
    foot: undefined,
    only: undefined,
    rows: outages.map((x) => {
      const st = outageStats(night, x);
      return { id: x.id, range: range(night, x), length: span((x.end ?? night.now) - x.start), waited: st.waited, stuck: st.stuck };
    }),
  };
}

export function Search({ className }: { className?: string }) {
  const nav = useNav();
  return (
    <form
      className={className}
      onSubmit={(e) => {
        e.preventDefault();
        const q = new FormData(e.currentTarget).get("q");
        nav.go({ view: "events", q: typeof q === "string" ? q : "" });
      }}
    >
      <Input name="q" defaultValue={nav.get("q") ?? ""} placeholder="Find an email, order or event ID" aria-label="Search events" />
    </form>
  );
}

// One 24-hour bar. Each failure is a link to its panel. The look decides every size and colour.
export function Bar({ night, app, outages, pct, className, gap, paused }: { night: Night; app: App; outages: Outage[]; pct: (t: number) => string; className?: string; gap: string; paused: string }) {
  const nav = useNav();
  return (
    <div className={cn("pointer-events-none relative", className)}>
      {outages.map((x) => (
        <Link
          key={x.id}
          href={nav.href({ outage: x.id }, "all")}
          title={`Every delivery to ${app.name} failed from ${hm(x.start)} to ${x.end === undefined ? "now" : hm(x.end)}. Click to see what happened.`}
          aria-label={`${app.name} failed from ${hm(x.start)} to ${x.end === undefined ? "now" : hm(x.end)}`}
          className={cn("pointer-events-auto absolute z-10 min-w-1.5", gap)}
          style={{ left: pct(x.start), right: `calc(100% - ${pct(x.end ?? night.now)})` }}
        />
      ))}
      {app.pausedByYouAt !== undefined && <div className={cn("absolute right-0", paused)} style={{ left: pct(app.pausedByYouAt) }} title="Paused by you" />}
    </div>
  );
}
