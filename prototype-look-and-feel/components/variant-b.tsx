"use client";

// Variant B, "The board": every sender-and-app pair is a row with a 24-hour bar and its counts.
// A failure shows as a gap across an app's rows. Details open in a side panel, so the board stays in view.
import { useState, type ReactNode } from "react";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { cn } from "cn";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  appOf, appStatus, deliveryTo, emailLine, filterEvents, lastEventFrom, outageStats, overview, SENDERS, type App, type Line, type Outage, type SenderName,
} from "@/lib/night";
import { ago, hm, hms, span, when } from "@/lib/time";
import { AppSettings, CodeNote, FirstScreen, Headers, History, Payload, Resend, StateWord, TryNow, who } from "./bits";
import { Mark } from "./logo";
import { useNav, useNight } from "./store";
import { Briefing } from "./variant-a";

const DAY = 86_400_000;
const TONE_DOT = { ok: "bg-good-dot", failing: "bg-warn", paused: "bg-trouble" };

export function VariantB({ briefing = false }: { briefing?: boolean }) {
  const { night } = useNight();
  const nav = useNav();
  const view = nav.get("view") ?? "board";
  const o = overview(night);
  const stuck = o.stuckByApp.reduce((n, g) => n + g.events.length, 0);
  const hide = briefing && view === "board";
  const item = (active: boolean) => cn("rounded-md px-2 py-1.5 whitespace-nowrap hover:bg-muted", active && "bg-muted font-medium");
  return (
    <div className="min-h-screen md:grid md:grid-cols-[13rem_1fr]">
      <aside className="border-b bg-muted/40 p-3 md:min-h-screen md:border-r md:border-b-0">
        <div className="px-2 font-semibold tracking-tight refined:hidden">Catchup</div>
        <Link href={nav.href({})} aria-label="Catchup, Home" className="hidden items-center px-2 text-lg font-semibold tracking-tight refined:flex">
          <Mark size={20} />
          <span className="-ml-[3px]">atchup</span>
        </Link>
        <nav className="mt-2 flex gap-1 overflow-x-auto text-sm md:flex-col">
          <Link href={nav.href({})} className={item(view === "board")}>
            Home
          </Link>
          <Link href={nav.href({ view: "events" })} className={item(view === "events")}>
            Events
          </Link>
          {["Test", "Messages"].map((name) => (
            <Tooltip key={name}>
              <TooltipTrigger render={<span className="px-2 py-1.5 opacity-40" />}>{name}</TooltipTrigger>
              <TooltipContent side="right">Not in this round of the prototype</TooltipContent>
            </Tooltip>
          ))}
          {night.apps.length > 0 && <div className="mt-4 hidden px-2 text-xs tracking-wide text-muted-foreground uppercase md:block">Apps</div>}
          {night.apps.map((app) => (
            <Link key={app.id} href={nav.href({ view: "app", id: app.id })} className={cn(item(view === "app" && nav.get("id") === app.id), "flex items-center gap-2")}>
              <span className={cn("size-2 shrink-0 rounded-full", TONE_DOT[appStatus(night, app).tone])} />
              <span className="truncate">{app.name}</span>
            </Link>
          ))}
          {night.apps.length > 0 && <div className="mt-4 hidden px-2 text-xs tracking-wide text-muted-foreground uppercase md:block">Senders</div>}
          {night.apps.length > 0 &&
            SENDERS.map((sender) => {
              const last = lastEventFrom(night, sender);
              return (
                <div key={sender} className="hidden px-2 py-1 md:block">
                  <div>{sender}</div>
                  <div className="text-xs text-muted-foreground">{last ? `last event ${ago(last, night.now)}` : "no event in the last 24 hours"}</div>
                </div>
              );
            })}
        </nav>
      </aside>
      <div className="min-w-0">
        {night.apps.length === 0 ? (
          <FirstScreen />
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b px-4 py-2 text-sm">
              <span className={cn("size-2.5 rounded-full", o.needs > 0 ? "bg-trouble" : o.failing.length > 0 ? "bg-warn" : "bg-good-dot", hide && "hidden")} />
              <span className={cn("font-medium", hide && "hidden")}>
                {o.needs > 0
                  ? [stuck > 0 ? `${stuck} stuck event${stuck === 1 ? "" : "s"}` : "", ...o.paused.map((p) => `${p.app.name} paused by you`)].filter(Boolean).join(", ")
                  : o.failing.length > 0
                    ? `${appOf(night, o.failing[0]?.appId ?? "")?.name} is failing. Nothing needs you yet`
                    : "Nothing needs you"}
              </span>
              <span className={cn("text-muted-foreground", hide && "hidden")}>{night.events.length} events in the last 24 hours</span>
              <form
                className="ml-auto w-full sm:w-64"
                onSubmit={(e) => {
                  e.preventDefault();
                  const q = new FormData(e.currentTarget).get("q");
                  nav.go({ view: "events", q: typeof q === "string" ? q : "" });
                }}
              >
                <Input name="q" defaultValue={nav.get("q") ?? ""} placeholder="Find an email, order or event ID" aria-label="Search events" />
              </form>
            </div>
            <main className="p-4">{view === "events" ? <Events /> : view === "app" ? <AppView /> : <Board briefing={briefing} />}</main>
          </>
        )}
      </div>
      <OutagePanel />
      <EventPanel />
    </div>
  );
}

function Cell({ children, tone, className }: { children: ReactNode; tone?: "wait" | "bad" | "dim"; className?: string }) {
  return (
    <div className={cn("hidden text-right tabular-nums md:block", tone === "wait" && "font-medium text-warn", tone === "bad" && "font-semibold text-trouble", tone === "dim" && "text-muted-foreground", className)}>
      {children}
    </div>
  );
}

const ROW = "grid grid-cols-[5.5rem_1fr] items-center gap-x-3 px-3 md:grid-cols-[7rem_minmax(10rem,1fr)_4rem_4.5rem_4rem_3.5rem_11rem]";

function Board({ briefing }: { briefing: boolean }) {
  const { night, act } = useNight();
  const nav = useNav();
  const o = overview(night);
  const from = night.now - DAY;
  const pct = (t: number) => `${Math.max(0, ((t - from) / DAY) * 100)}%`;
  const SIX = DAY / 4;
  const IST = 330 * 60_000;
  const firstTick = Math.ceil((from + IST) / SIX) * SIX - IST;
  const ticks = [0, 1, 2, 3].map((i) => firstTick + i * SIX).filter((t) => (t - from) / DAY > 0.06 && (t - from) / DAY < 0.84);
  return (
    <div className="space-y-5">
      {briefing && (
        <div className="max-w-3xl px-1 pt-4 pb-3 refined:max-w-none refined:px-0">
          <Briefing
            links={{
              outage: (id) => nav.href({ outage: id }, "all"),
              event: (id) => nav.href({ ev: id }, "all"),
              stuck: nav.href({ view: "events", state: "stuck" }),
            }}
          />
        </div>
      )}
      {!briefing && o.needs > 0 && (
        <div className="rounded-lg border border-trouble/30 bg-trouble/10 text-sm">
          <div className="border-b border-trouble/30 px-3 py-1.5 text-xs font-semibold tracking-wide text-trouble uppercase">Needs you</div>
          {o.stuckByApp.map(({ app, events }) => (
            <div key={app.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2">
              <span className="font-medium">
                {events.length} stuck → {app.name}
              </span>
              <span className="text-muted-foreground">failed 5 times each, last reply {deliveryTo(events[0] ?? { deliveries: [] }, app.id)?.lines.findLast((l) => l.ok === false)?.reply}</span>
              <span className="ml-auto flex gap-2">
                <Link href={nav.href({ view: "events", state: "stuck", app: app.id })} className="self-center underline underline-offset-2">
                  View
                </Link>
                <Resend ids={events.map((e) => e.id)} appId={app.id} size="sm">
                  Re-send {events.length}
                </Resend>
              </span>
            </div>
          ))}
          {o.paused.map(({ app, waiting }) => (
            <div key={app.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2">
              <span className="font-medium">{app.name} paused by you</span>
              <span className="text-muted-foreground">
                since {when(app.pausedByYouAt ?? night.now, night.now)}, {waiting} waiting
              </span>
              <Button size="sm" className="ml-auto" onClick={() => act({ type: "resume", appId: app.id })}>
                Resume
              </Button>
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-1">
        <h2 className="text-base font-semibold">Your apps, last 24 hours</h2>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-3 w-5 rounded-sm bg-track" /> delivering
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-3 w-2 bg-warn" /> every delivery failed
          </span>
          {night.apps.some((a) => a.pausedByYouAt !== undefined) && (
            <span className="inline-flex items-center gap-1.5">
              <span className="h-3 w-5 bg-[repeating-linear-gradient(135deg,var(--trouble)_0_3px,transparent_3px_7px)]" /> paused by you
            </span>
          )}
        </div>
      </div>
      <div className="rounded-lg border text-sm">
        <div className={cn(ROW, "border-b py-2 text-xs text-muted-foreground")}>
          <div>From</div>
          <div className="relative h-4 font-mono">
            {ticks.map((t) => (
              <span key={t} className="absolute -translate-x-1/2" style={{ left: pct(t) }}>
                {hm(t)}
              </span>
            ))}
            <span className="absolute right-0">now</span>
          </div>
          <Cell>Arrived</Cell>
          <Cell>Delivered</Cell>
          <Cell>Waiting</Cell>
          <Cell>Stuck</Cell>
          <div className="hidden md:block">Last reply</div>
        </div>
        {night.apps.map((app) => {
          const status = appStatus(night, app);
          const outages = night.outages.filter((x) => x.appId === app.id);
          return (
            <div key={app.id} className="border-b last:border-b-0">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 bg-muted/40 px-3 py-2">
                <span className={cn("size-2 rounded-full", TONE_DOT[status.tone])} />
                <Link href={nav.href({ view: "app", id: app.id })} className="font-semibold hover:underline">
                  {app.name}
                </Link>
                <span className="text-muted-foreground">{status.text}</span>
                <span className="ml-auto max-w-full truncate font-mono text-xs text-muted-foreground">{app.url}</span>
              </div>
              {outages.length > 0 && (
                <div className="flex gap-2 overflow-x-auto px-3 pt-2 sm:flex-wrap">
                  {outages.map((outage) => {
                    const s = outageStats(night, outage);
                    return (
                      <Link
                        key={outage.id}
                        href={nav.href({ outage: outage.id }, "all")}
                        className="shrink-0 rounded-md border border-warn/40 bg-warn/10 px-2 py-1 text-xs whitespace-nowrap hover:bg-warn/20"
                      >
                        <span className="font-mono">
                          {hm(outage.start)}–{outage.end === undefined ? "now" : hm(outage.end)}
                        </span>{" "}
                        {s.waited} waited,{" "}
                        {outage.end === undefined ? "still failing" : s.stuck > 0 ? <b className="text-trouble">{s.stuck} stuck</b> : "all delivered"}
                      </Link>
                    );
                  })}
                </div>
              )}
              {app.senders.map((sender) => (
                <PairRow key={sender} app={app} sender={sender} outages={outages} pct={pct} />
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function PairRow({ app, sender, outages, pct }: { app: App; sender: SenderName; outages: Outage[]; pct: (t: number) => string }) {
  const { night } = useNight();
  const nav = useNav();
  const events = night.events.filter((e) => e.sender === sender && deliveryTo(e, app.id));
  const count = (states: string[]) => events.filter((e) => states.includes(deliveryTo(e, app.id)?.state ?? "")).length;
  const waiting = count(["held", "retrying"]);
  const stuck = count(["stuck"]);
  const newest = events
    .flatMap((e) => deliveryTo(e, app.id)?.lines ?? [])
    .filter((l) => l.reply)
    .reduce<Line | undefined>((best, l) => (!best || l.at > best.at ? l : best), undefined);
  const gaps = outages.filter((x) => night.events.some((e) => e.outageId === x.id && e.sender === sender));
  return (
    <div className={cn(ROW, "relative py-2 hover:bg-muted/30")}>
      <Link href={nav.href({ view: "events", app: app.id, sender })} className="after:absolute after:inset-0">
        {sender}
      </Link>
      <div className="pointer-events-none relative h-5 overflow-hidden rounded-sm bg-track">
        {gaps.map((x) => (
          <Tooltip key={x.id}>
            <TooltipTrigger
              render={
                <Link
                  href={nav.href({ outage: x.id }, "all")}
                  aria-label={`Every delivery failed from ${hm(x.start)} to ${x.end === undefined ? "now" : hm(x.end)}. See what happened.`}
                  className="pointer-events-auto absolute inset-y-0 z-10 min-w-2 bg-warn hover:brightness-110"
                  style={{ left: pct(x.start), right: `calc(100% - ${pct(x.end ?? night.now)})` }}
                />
              }
            />
            <TooltipContent className="flex-col items-start gap-0.5">
              <span className="font-medium">Every delivery failed</span>
              <span>
                {hm(x.start)} to {x.end === undefined ? "now" : hm(x.end)}, {span((x.end ?? night.now) - x.start)}
              </span>
            </TooltipContent>
          </Tooltip>
        ))}
        {app.pausedByYouAt !== undefined && (
          <Tooltip>
            <TooltipTrigger
              render={
                <div
                  className="pointer-events-auto absolute inset-y-0 right-0 bg-[repeating-linear-gradient(135deg,var(--trouble)_0_3px,transparent_3px_7px)]"
                  style={{ left: pct(app.pausedByYouAt) }}
                />
              }
            />
            <TooltipContent>Paused by you since {hm(app.pausedByYouAt)}</TooltipContent>
          </Tooltip>
        )}
      </div>
      <Cell>{events.length}</Cell>
      <Cell>{count(["delivered"])}</Cell>
      <Cell tone={waiting > 0 ? "wait" : "dim"}>{waiting}</Cell>
      <Cell tone={stuck > 0 ? "bad" : "dim"}>{stuck}</Cell>
      <div className={cn("hidden items-center gap-1 text-xs md:flex", newest?.ok === false ? "text-trouble" : "text-muted-foreground")}>
        <span className="truncate">{newest ? `${newest.reply}, ${hm(newest.at)}` : ""}</span>
        <ChevronRight className="ml-auto size-4 shrink-0 text-muted-foreground/60" />
      </div>
      <div className="col-span-2 mt-1 text-xs text-muted-foreground md:hidden">
        {events.length} arrived, {count(["delivered"])} delivered
        {waiting > 0 && <span className="font-medium text-warn">, {waiting} waiting</span>}
        {stuck > 0 && <span className="font-semibold text-trouble">, {stuck} stuck</span>}
      </div>
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: ReactNode; tone?: "bad" | "wait" }) {
  return (
    <div className="rounded-md border px-3 py-2">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={cn("text-lg font-semibold tabular-nums", tone === "bad" && "text-trouble", tone === "wait" && "text-warn")}>{value}</div>
    </div>
  );
}

const WIDE = "w-full overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-xl";

function OutagePanel() {
  const { night } = useNight();
  const nav = useNav();
  const outage = night.outages.find((x) => x.id === nav.get("outage"));
  const app = outage ? appOf(night, outage.appId) : undefined;
  if (!outage || !app) return null;
  const s = outageStats(night, outage);
  const over = outage.end !== undefined;
  const stuckIds = s.events.filter((e) => deliveryTo(e, app.id)?.state === "stuck").map((e) => e.id);
  return (
    <Sheet open={nav.get("ev") === null} onOpenChange={(open) => !open && nav.go({ outage: null, ev: null }, "all")}>
      <SheetContent className={WIDE}>
        <SheetHeader className="pr-12">
          <SheetTitle>
            {app.name}: {when(outage.start, night.now)} to {over ? hm(outage.end ?? night.now) : "now"}
          </SheetTitle>
          <SheetDescription>
            {over ? `Every delivery failed for ${span((outage.end ?? night.now) - outage.start)}. ` : ""}
            {emailLine(night, outage)}
          </SheetDescription>
        </SheetHeader>
        <div className="space-y-5 px-4 pb-28">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Stat label={over ? "Waited" : "Waiting"} value={s.waited} tone={over ? undefined : "wait"} />
            <Stat label="Delivered" value={s.delivered} />
            <Stat label="Stuck" value={s.stuck} tone={s.stuck > 0 ? "bad" : undefined} />
            <Stat label="Customers" value={s.noEmail > 0 ? `${s.customers}+` : s.customers} />
          </div>
          <div className="space-y-1">
            <CodeNote outage={outage} />
            <p>Last reply from the app: {outage.lastReply}.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {stuckIds.length > 0 && (
              <Resend ids={stuckIds} appId={app.id}>
                Re-send {stuckIds.length} stuck
              </Resend>
            )}
            {!over && <TryNow appId={app.id} />}
          </div>
          <ol className="space-y-1.5 border-l pl-3">
            {outage.steps.map((step, i) => (
              <li key={i} className="grid grid-cols-[4.25rem_1fr] gap-x-2">
                <time className="pt-0.5 font-mono text-xs text-muted-foreground">{hms(step.at)}</time>
                <span>{step.text}</span>
              </li>
            ))}
          </ol>
          <div>
            <div className="mb-1 flex items-baseline justify-between">
              <h3 className="font-medium">Events</h3>
              <Link href={nav.href({ view: "events", outageId: outage.id })} className="text-xs underline underline-offset-2">
                Open all {s.waited} in Events
              </Link>
            </div>
            <Table className="text-xs">
              <TableBody>
                {s.events.slice(0, 40).map((ev) => (
                  <TableRow key={ev.id}>
                    <TableCell className="py-1 pl-0 font-mono text-muted-foreground">{hm(ev.receivedAt)}</TableCell>
                    <TableCell className="py-1 pl-0">
                      <Link href={nav.href({ ev: ev.id }, "all")} className="hover:underline">
                        {ev.title}
                      </Link>
                    </TableCell>
                    <TableCell className="max-w-40 truncate py-1 pl-0 text-muted-foreground">{who(ev)}</TableCell>
                    <TableCell className="py-1 pr-0 text-right">
                      <StateWord state={deliveryTo(ev, app.id)?.state ?? "delivered"} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}

export function EventPanel() {
  const { night } = useNight();
  const nav = useNav();
  const id = nav.get("ev");
  const ev = night.events.find((e) => e.id === id);
  if (!ev) return null;
  const list = filterEvents(night, {
    q: nav.get("q") ?? "",
    state: nav.get("state") ?? "all",
    appId: nav.get("app") ?? undefined,
    sender: nav.get("sender") ?? undefined,
    outageId: nav.get("outage") ?? nav.get("outageId") ?? undefined,
  });
  const index = list.findIndex((e) => e.id === ev.id);
  const prev = list[index - 1];
  const next = list[index + 1];
  return (
    <Sheet open onOpenChange={(open) => !open && nav.go({ ev: null }, "all")}>
      <SheetContent className={WIDE}>
        <SheetHeader className="pr-12">
          <SheetDescription>
            {ev.sender} sent <span className="font-mono">{ev.type}</span>, arrived {when(ev.receivedAt, night.now)}
          </SheetDescription>
          <SheetTitle>{ev.title}</SheetTitle>
          <div className="text-xs break-all text-muted-foreground">
            {who(ev)}
            {ev.order && `, order #${ev.order}`}
          </div>
          <div className="mt-2 flex items-center gap-2 text-xs">
            {nav.get("outage") && (
              <Link href={nav.href({ ev: null }, "all")} className="underline underline-offset-2">
                Back to the failure
              </Link>
            )}
            <span className="ml-auto text-muted-foreground">
              {index + 1} of {list.length}
            </span>
            <Button size="xs" variant="outline" disabled={!prev} onClick={() => prev && nav.replace({ ev: prev.id }, "all")}>
              Newer
            </Button>
            <Button size="xs" variant="outline" disabled={!next} onClick={() => next && nav.replace({ ev: next.id }, "all")}>
              Older
            </Button>
          </div>
        </SheetHeader>
        <Tabs defaultValue="deliveries" className="px-4 pb-28">
          <TabsList>
            <TabsTrigger value="deliveries">Deliveries</TabsTrigger>
            <TabsTrigger value="payload">Payload</TabsTrigger>
            <TabsTrigger value="headers">Headers</TabsTrigger>
          </TabsList>
          <TabsContent value="deliveries" className="space-y-5 pt-2">
            {ev.deliveries.map((d) => {
              const app = appOf(night, d.appId);
              return (
                <section key={d.appId} className="rounded-md border p-3">
                  <div className="mb-2 flex flex-wrap items-center gap-2">
                    <span className="font-medium">{app?.name}</span>
                    <StateWord state={d.state} />
                    <span className="ml-auto">
                      <Resend ids={[ev.id]} appId={d.appId} variant={d.state === "stuck" ? "default" : "outline"} size="xs">
                        Re-send
                      </Resend>
                    </span>
                  </div>
                  <History lines={d.lines} />
                </section>
              );
            })}
          </TabsContent>
          <TabsContent value="payload" className="pt-2">
            <Payload ev={ev} />
          </TabsContent>
          <TabsContent value="headers" className="space-y-3 pt-2">
            <Headers ev={ev} />
            <p className="font-mono text-xs text-muted-foreground">
              Event ID {ev.id}
              <br />
              {ev.sender}&apos;s ID {ev.senderId}
            </p>
          </TabsContent>
        </Tabs>
      </SheetContent>
    </Sheet>
  );
}

function Chip({ href, on, children }: { href: string; on: boolean; children: ReactNode }) {
  return (
    <Link href={href} className={cn("rounded-full border px-2.5 py-0.5 text-xs whitespace-nowrap", on ? "border-foreground bg-foreground text-background" : "hover:bg-muted")}>
      {children}
    </Link>
  );
}

export function Events() {
  const { night } = useNight();
  const nav = useNav();
  const filter = {
    q: nav.get("q") ?? "",
    state: nav.get("state") ?? "all",
    appId: nav.get("app") ?? undefined,
    sender: nav.get("sender") ?? undefined,
    outageId: nav.get("outageId") ?? undefined,
  };
  const events = filterEvents(night, filter);
  const [picked, setPicked] = useState<string[]>([]);
  const [shown, setShown] = useState(100);
  const [target, setTarget] = useState(filter.appId ?? night.apps[0]?.id ?? "");
  const chosen = events.filter((e) => picked.includes(e.id) && deliveryTo(e, target));
  const outage = night.outages.find((x) => x.id === filter.outageId);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {["all", "stuck", "waiting", "delivered"].map((s) => (
          <Chip key={s} href={nav.href({ state: s === "all" ? null : s, ev: null }, "all")} on={filter.state === s}>
            {s === "all" ? "Any state" : s[0]?.toUpperCase() + s.slice(1)} {s !== "all" && filterEvents(night, { ...filter, state: s }).length}
          </Chip>
        ))}
        <span className="mx-1 h-4 border-l" />
        {night.apps.map((app) => (
          <Chip key={app.id} href={nav.href({ app: filter.appId === app.id ? null : app.id, ev: null }, "all")} on={filter.appId === app.id}>
            → {app.name}
          </Chip>
        ))}
        <span className="mx-1 h-4 border-l" />
        {SENDERS.map((sender) => (
          <Chip key={sender} href={nav.href({ sender: filter.sender === sender ? null : sender, ev: null }, "all")} on={filter.sender === sender}>
            {sender}
          </Chip>
        ))}
        {outage && (
          <Chip href={nav.href({ outageId: null }, "all")} on>
            Waited {hm(outage.start)}–{outage.end === undefined ? "now" : hm(outage.end)} ×
          </Chip>
        )}
        {filter.q && (
          <Chip href={nav.href({ q: null }, "all")} on>
            “{filter.q}” ×
          </Chip>
        )}
      </div>
      <div className="flex min-h-8 flex-wrap items-center gap-3 text-sm">
        <span className="text-muted-foreground">{events.length} events</span>
        {picked.length > 0 && (
          <>
            <span className="font-medium">{picked.length} selected</span>
            <Select<string> items={night.apps.map((app) => ({ value: app.id, label: `to ${app.name}` }))} value={target} onValueChange={(id) => id && setTarget(id)}>
              <SelectTrigger size="sm" aria-label="Re-send to">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {night.apps.map((app) => (
                  <SelectItem key={app.id} value={app.id}>
                    to {app.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Resend ids={chosen.map((e) => e.id)} appId={target} size="sm">
              Re-send {chosen.length}
            </Resend>
            <Button variant="link" size="xs" className="px-0" onClick={() => setPicked([])}>
              Clear
            </Button>
          </>
        )}
      </div>
      {events.length === 0 ? (
        <p className="rounded-lg border px-4 py-10 text-center text-sm text-muted-foreground">
          No event matches. Search looks at the customer&apos;s email and name, the order number, the event&apos;s name and its ID.
        </p>
      ) : (
        <div className="rounded-lg border">
          <Table>
            <TableHeader className="bg-muted/40 text-xs">
              <TableRow className="hover:bg-transparent">
                <TableHead className="h-9 w-8 pl-3">
                  <Checkbox
                    aria-label={`Select all ${events.length}`}
                    checked={picked.length === events.length}
                    onCheckedChange={(on) => setPicked(on ? events.map((x) => x.id) : [])}
                  />
                </TableHead>
                <TableHead className="h-9 text-muted-foreground">Arrived</TableHead>
                <TableHead className="h-9 text-muted-foreground">Sender</TableHead>
                <TableHead className="h-9 text-muted-foreground">Event</TableHead>
                <TableHead className="h-9 text-muted-foreground">Customer</TableHead>
                {night.apps.map((app) => (
                  <TableHead key={app.id} className="h-9 max-w-40 truncate text-muted-foreground">
                    → {app.name}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {events.slice(0, shown).map((ev) => (
                <TableRow key={ev.id} data-state={nav.get("ev") === ev.id || picked.includes(ev.id) ? "selected" : undefined}>
                  <TableCell className="py-1.5 pl-3">
                    <Checkbox
                      aria-label={`Select ${ev.title}`}
                      checked={picked.includes(ev.id)}
                      onCheckedChange={(on) => setPicked(on ? [...picked, ev.id] : picked.filter((x) => x !== ev.id))}
                    />
                  </TableCell>
                  <TableCell className="py-1.5 font-mono text-xs text-muted-foreground">{when(ev.receivedAt, night.now)}</TableCell>
                  <TableCell className="py-1.5">{ev.sender}</TableCell>
                  <TableCell className="py-1.5">
                    <Link href={nav.href({ ev: ev.id }, "all")} className="hover:underline">
                      {ev.title}
                    </Link>
                  </TableCell>
                  <TableCell className="max-w-56 truncate py-1.5 text-muted-foreground">{who(ev)}</TableCell>
                  {night.apps.map((app) => {
                    const d = deliveryTo(ev, app.id);
                    return (
                      <TableCell key={app.id} className="py-1.5 text-xs">
                        {d ? <StateWord state={d.state} /> : <span className="text-muted-foreground">not sent here</span>}
                      </TableCell>
                    );
                  })}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {events.length > shown && (
        <Button variant="outline" onClick={() => setShown(shown + 200)}>
          Show 200 more of the {events.length - shown} left
        </Button>
      )}
    </div>
  );
}

export function AppView() {
  const { night, act } = useNight();
  const nav = useNav();
  const app = appOf(night, nav.get("id") ?? "");
  if (!app) return <p>That app is not in this login.</p>;
  const open = night.outages.find((x) => x.appId === app.id && x.end === undefined);
  const all = night.outages.filter((x) => x.appId === app.id);
  const mine = night.events.filter((e) => deliveryTo(e, app.id));
  const waiting = mine.filter((e) => ["held", "retrying"].includes(deliveryTo(e, app.id)?.state ?? ""));
  const stuck = mine.filter((e) => deliveryTo(e, app.id)?.state === "stuck");
  const status = appStatus(night, app);
  return (
    <div className="grid gap-5 lg:grid-cols-[1fr_20rem]">
      <div className="space-y-4">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-semibold">
            <span className={cn("size-2.5 rounded-full", TONE_DOT[status.tone])} />
            {app.name}
          </h1>
          <p className="font-mono text-xs break-all text-muted-foreground">{app.url}</p>
        </div>
        <div className="rounded-lg border p-3 text-sm">
          <p className="font-medium">{open && status.tone === "failing" ? emailLine(night, open) : `${status.text}.`}</p>
          {open && (
            <div className="mt-1 space-y-1">
              <p>Last reply from the app: {open.lastReply}.</p>
              <CodeNote outage={open} />
            </div>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            {open && status.tone === "failing" && <TryNow appId={app.id} />}
            {stuck.length > 0 && (
              <Resend ids={stuck.map((e) => e.id)} appId={app.id}>
                Re-send {stuck.length} stuck
              </Resend>
            )}
            {app.pausedByYouAt === undefined ? (
              <Button variant="outline" onClick={() => act({ type: "pause", appId: app.id })}>
                Pause
              </Button>
            ) : (
              <Button onClick={() => act({ type: "resume", appId: app.id })}>Resume and send {waiting.length}</Button>
            )}
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Stat label="Arrived, 24 hours" value={mine.length} />
          <Stat label="Delivered" value={mine.length - waiting.length - stuck.length} />
          <Stat label="Waiting" value={waiting.length} tone={waiting.length > 0 ? "wait" : undefined} />
          <Stat label="Stuck" value={stuck.length} tone={stuck.length > 0 ? "bad" : undefined} />
        </div>
        {all.length > 0 && (
          <div className="rounded-lg border">
            <Table>
              <TableBody>
                {all.map((x) => {
                  const s = outageStats(night, x);
                  return (
                    <TableRow key={x.id}>
                      <TableCell className="px-3 py-1.5 font-mono text-xs">
                        <Link href={nav.href({ outage: x.id }, "all")} className="hover:underline">
                          {when(x.start, night.now)} to {x.end === undefined ? "now" : hm(x.end)}
                        </Link>
                      </TableCell>
                      <TableCell className="px-3 py-1.5">{span((x.end ?? night.now) - x.start)}</TableCell>
                      <TableCell className="px-3 py-1.5 text-right tabular-nums">{s.waited} waited</TableCell>
                      <TableCell className="px-3 py-1.5 text-right tabular-nums">{s.stuck} stuck</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </div>
      <div className="h-fit rounded-lg border p-3">
        <h2 className="mb-3 text-sm font-semibold">Settings</h2>
        <AppSettings app={app} />
      </div>
    </div>
  );
}
