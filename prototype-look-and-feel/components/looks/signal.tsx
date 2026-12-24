"use client";

// PROTOTYPE look "Signal": you know the answer before you read a word. The top of the page is a band that
// takes the colour of the state: dark when nothing needs you, yellow while an app fails, red when you are needed.
import type { ReactNode } from "react";
import Link from "next/link";
import { cn } from "cn";
import { Button, buttonVariants } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { appOf, appStatus, deliveryTo, emailLine, lastEventFrom, outageStats, SENDERS, type App, type SenderName } from "@/lib/night";
import { ago, date, hm, hms, span, when } from "@/lib/time";
import { CodeNote, FirstScreen, Resend, who } from "../bits";
import { useNav, useNight } from "../store";
import { AppView, EventPanel, Events } from "../variant-b";
import { Bar, dayScale, failingCopy, handledCopy, pairStats, pausedCopy, range, Search, stuckCopy, useHome, type Tone } from "./shared";

const BIG = "h-11 px-5 text-base";
const HATCH = "bg-[repeating-linear-gradient(135deg,var(--trouble)_0_3px,transparent_3px_7px)]";
const BAND: Record<Tone, string> = {
  calm: "bg-card text-foreground",
  failing: "bg-warn text-black",
  needs: "bg-trouble text-black",
};

export function Signal() {
  const { night } = useNight();
  const nav = useNav();
  const view = nav.get("view") ?? "home";
  const item = (active: boolean) => cn("flex items-center gap-2 rounded-full px-3.5 py-1.5 whitespace-nowrap", active ? "bg-foreground font-semibold text-background" : "hover:bg-muted");
  const label = "mt-7 hidden px-3.5 pb-1 text-sm text-muted-foreground md:block";
  return (
    <div className="min-h-screen md:grid md:grid-cols-[14rem_1fr]">
      <aside className="p-4 md:min-h-screen">
        <div className="px-3.5 font-heading text-2xl font-bold tracking-tight">Catchup</div>
        <nav className="mt-4 flex gap-1 overflow-x-auto text-[15px] md:mt-6 md:block md:space-y-0.5">
          <Link href={nav.href({})} className={item(view === "home")}>
            Home
          </Link>
          <Link href={nav.href({ view: "events" })} className={item(view === "events")}>
            Events
          </Link>
          <span className={cn(item(false), "opacity-40 hover:bg-transparent")} title="Not in this round of the prototype">
            Test
          </span>
          <span className={cn(item(false), "opacity-40 hover:bg-transparent")} title="Not in this round of the prototype">
            Messages
          </span>
          {night.apps.length > 0 && <div className={label}>Apps</div>}
          {night.apps.map((app) => {
            const tone = appStatus(night, app).tone;
            return (
              <Link key={app.id} href={nav.href({ view: "app", id: app.id })} className={item(view === "app" && nav.get("id") === app.id)}>
                <span className="truncate">{app.name}</span>
                {tone !== "ok" && <span className={cn("ml-auto rounded-full px-2 text-xs font-semibold text-black", tone === "failing" ? "bg-warn" : "bg-trouble")}>{tone === "failing" ? "failing" : "paused"}</span>}
              </Link>
            );
          })}
          {night.apps.length > 0 && <div className={label}>Senders</div>}
          {night.apps.length > 0 &&
            SENDERS.map((sender) => {
              const last = lastEventFrom(night, sender);
              return (
                <div key={sender} className="hidden px-3.5 py-1.5 md:block">
                  {sender}
                  <span className="block text-xs text-muted-foreground">{last ? `last event ${ago(last, night.now)}` : "no event in the last 24 hours"}</span>
                </div>
              );
            })}
        </nav>
      </aside>
      <div className="min-w-0 px-4 pb-10 md:py-4 md:pr-6 md:pl-0">
        {night.apps.length === 0 ? (
          <FirstScreen />
        ) : view === "events" || view === "app" ? (
          <>
            <Search className="w-full md:ml-auto md:w-72" />
            <main className="mt-6">{view === "events" ? <Events /> : <AppView />}</main>
          </>
        ) : (
          <Home />
        )}
      </div>
      <OutagePanel />
      <EventPanel />
    </div>
  );
}

function Block({ label, tone, title, children }: { label: string; tone: Tone; title: string; children: ReactNode }) {
  return (
    <section className="grid gap-x-8 gap-y-2 border-t-2 border-foreground/15 pt-6 lg:grid-cols-[11rem_minmax(0,46rem)]">
      <div className={cn("font-heading text-lg font-semibold", tone === "needs" ? "text-trouble" : tone === "failing" ? "text-warn" : "text-muted-foreground")}>{label}</div>
      <div>
        <h2 className="font-heading text-[1.7rem] leading-9 font-semibold tracking-tight">{title}</h2>
        <div className="mt-3 space-y-2 text-base leading-7">{children}</div>
      </div>
    </section>
  );
}

function Home() {
  const { night, o, tone, headline, sub, links } = useHome();
  const { act } = useNight();
  return (
    <div>
      <header className={cn("rounded-3xl px-6 pt-5 pb-9 transition-colors duration-700 sm:px-10", BAND[tone])}>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
          <p className="text-sm font-medium opacity-70">
            {date(night.now)}, {hm(night.now)}
          </p>
          <Search className={cn("w-full sm:ml-auto sm:w-72", tone !== "calm" && "[&_input]:border-black/40 [&_input]:bg-black/10 [&_input]:text-black [&_input]:placeholder:text-black/60")} />
        </div>
        <h1 className="mt-10 font-heading text-[clamp(2.75rem,7vw,5.5rem)] leading-[0.95] font-bold tracking-[-0.035em] text-balance">{headline}</h1>
        <p className="mt-5 text-xl font-medium opacity-75">{sub}</p>
      </header>

      <div className="mt-10 space-y-10 px-2 sm:px-6">
        {o.stuckByApp.map(({ app, events }) => {
          const c = stuckCopy(night, app, events);
          return (
            <Block key={app.id} label="Needs you" tone="needs" title={c.title}>
              <p>{c.body}</p>
              <ul>
                {events.slice(0, 5).map((ev) => (
                  <li key={ev.id}>
                    <Link href={links.event(ev.id)} className="font-medium underline underline-offset-4">
                      {ev.title}
                    </Link>
                    <span className="text-muted-foreground">
                      {" "}
                      arrived {when(ev.receivedAt, night.now)}, {who(ev)}
                    </span>
                  </li>
                ))}
              </ul>
              <div className="flex flex-wrap items-center gap-3 pt-3">
                <Resend ids={events.map((e) => e.id)} appId={app.id} className={cn(BIG, "bg-trouble font-semibold text-black hover:bg-trouble/85")}>
                  {c.button}
                </Resend>
                <Link href={links.stuck} className={cn(buttonVariants({ variant: "outline" }), BIG)}>
                  Look at them first
                </Link>
                {c.told && <span className="text-sm text-muted-foreground">{c.told}</span>}
              </div>
            </Block>
          );
        })}

        {o.paused.map(({ app, waiting }) => {
          const c = pausedCopy(night, app, waiting);
          return (
            <Block key={app.id} label="Needs you" tone="needs" title={c.title}>
              <p>{c.body}</p>
              <div className="pt-3">
                <Button className={cn(BIG, "bg-trouble font-semibold text-black hover:bg-trouble/85")} onClick={() => act({ type: "resume", appId: app.id })}>
                  {c.button}
                </Button>
              </div>
            </Block>
          );
        })}

        {o.failing.map((outage) => {
          const c = failingCopy(night, outage);
          return (
            <Block key={outage.id} label="Happening now" tone="failing" title={c.title}>
              <p>{c.body}</p>
              <p>{c.last}</p>
              <CodeNote outage={outage} />
              <div className="flex flex-wrap gap-3 pt-3">
                <Button variant="outline" className={BIG} onClick={() => act({ type: "tryNow", appId: outage.appId })}>
                  Try now
                </Button>
                <Link href={links.outage(outage.id)} className={cn(buttonVariants({ variant: "outline" }), BIG)}>
                  See what is happening
                </Link>
              </div>
              {c.pressed && <p className="text-sm text-muted-foreground">{c.pressed}</p>}
            </Block>
          );
        })}

        {o.handled.map(({ app, outages }) => {
          const c = handledCopy(night, app, outages);
          return (
            <Block key={app.id} label="Handled without you" tone="calm" title={c.title}>
              <p>{c.body}</p>
              {c.only && <CodeNote outage={c.only} short />}
              {c.foot && <p className="text-muted-foreground">{c.foot}</p>}
              {c.only && (
                <Link href={links.outage(c.only.id)} className="inline-block font-semibold underline underline-offset-4">
                  See what happened, minute by minute
                </Link>
              )}
              {c.rows.length > 0 && (
                <ul className="pt-1">
                  {c.rows.map((row) => (
                    <li key={row.id}>
                      <Link href={links.outage(row.id)} className="-mx-3 grid grid-cols-[1fr_auto] gap-x-4 rounded-full px-3 py-1 hover:bg-muted sm:grid-cols-[13rem_7rem_1fr]">
                        <span className="font-medium tabular-nums">{row.range}</span>
                        <span className="hidden text-muted-foreground sm:block">{row.length}</span>
                        <span className="text-right sm:text-left">
                          {row.waited} waited{row.stuck > 0 ? <span className="font-semibold text-trouble">, {row.stuck} stuck</span> : <span className="text-muted-foreground">, all delivered</span>}
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </Block>
          );
        })}

        <Apps />
      </div>
    </div>
  );
}

const ROW = "grid grid-cols-[5.5rem_1fr] items-center gap-x-4 md:grid-cols-[6.5rem_minmax(10rem,1fr)_4.5rem_5rem_4.5rem_3.5rem_10rem]";

function Apps() {
  const { night, links } = useHome();
  const { pct, six } = dayScale(night.now);
  const num = "hidden text-right md:block";
  return (
    <section className="border-t-2 border-foreground/15 pt-6">
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
        <h2 className="font-heading text-[1.7rem] font-semibold tracking-tight">Your apps, last 24 hours</h2>
        <div className="flex flex-wrap gap-x-5 text-sm text-muted-foreground">
          <span className="inline-flex items-center gap-2">
            <span className="h-3 w-3 rounded-full bg-warn" /> every delivery failed
          </span>
          {night.apps.some((a) => a.pausedByYouAt !== undefined) && (
            <span className="inline-flex items-center gap-2">
              <span className={cn("h-3 w-6 rounded-full", HATCH)} /> paused by you
            </span>
          )}
        </div>
      </div>
      <div className={cn(ROW, "mt-5 text-sm text-muted-foreground")}>
        <div />
        <div className="relative h-5 tabular-nums">
          {six.map((t) => (
            <span key={t} className="absolute -translate-x-1/2" style={{ left: pct(t) }}>
              {hm(t)}
            </span>
          ))}
          <span className="absolute right-0">now</span>
        </div>
        <div className={num}>Arrived</div>
        <div className={num}>Delivered</div>
        <div className={num}>Waiting</div>
        <div className={num}>Stuck</div>
        <div className="hidden md:block">Last reply</div>
      </div>
      {night.apps.map((app) => {
        const status = appStatus(night, app);
        const outages = night.outages.filter((x) => x.appId === app.id);
        return (
          <div key={app.id} className="mt-3 rounded-3xl bg-card px-5 py-4">
            <div className="flex flex-wrap items-baseline gap-x-3">
              <Link href={links.app(app.id)} className="font-heading text-xl font-semibold hover:underline">
                {app.name}
              </Link>
              <span className={status.tone === "ok" ? "text-muted-foreground" : status.tone === "failing" ? "font-semibold text-warn" : "font-semibold text-trouble"}>{status.text}</span>
              <span className="ml-auto max-w-full truncate font-mono text-xs text-muted-foreground">{app.url}</span>
            </div>
            {outages.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-2 text-sm">
                {outages.map((x) => {
                  const s = outageStats(night, x);
                  return (
                    <Link key={x.id} href={links.outage(x.id)} className="rounded-full bg-muted px-3 py-0.5 whitespace-nowrap hover:bg-foreground/20">
                      <span className="font-medium tabular-nums">{range(night, x)}</span> {s.waited} waited, {x.end === undefined ? "still failing" : s.stuck > 0 ? <b className="text-trouble">{s.stuck} stuck</b> : "all delivered"}
                    </Link>
                  );
                })}
              </div>
            )}
            <div className="mt-3">
              {app.senders.map((sender) => (
                <Pair key={sender} app={app} sender={sender} pct={pct} />
              ))}
            </div>
          </div>
        );
      })}
    </section>
  );
}

function Pair({ app, sender, pct }: { app: App; sender: SenderName; pct: (t: number) => string }) {
  const { night, links } = useHome();
  const s = pairStats(night, app, sender);
  const num = "hidden text-right font-heading text-lg tabular-nums md:block";
  return (
    <div className={cn(ROW, "relative -mx-3 rounded-full px-3 py-1.5 hover:bg-muted")}>
      <Link href={links.pair(app.id, sender)} title={`See the events from ${sender} to ${app.name}`} className="font-medium after:absolute after:inset-0">
        {sender}
      </Link>
      <Bar night={night} app={app} outages={s.gaps} pct={pct} className="h-3.5 overflow-hidden rounded-full bg-track" gap="inset-y-0 bg-warn hover:brightness-110" paused={cn("inset-y-0", HATCH)} />
      <div className={num}>{s.arrived}</div>
      <div className={num}>{s.delivered}</div>
      <div className={cn(num, s.waiting > 0 ? "font-semibold text-warn" : "text-muted-foreground/50")}>{s.waiting}</div>
      <div className={cn(num, s.stuck > 0 ? "font-bold text-trouble" : "text-muted-foreground/50")}>{s.stuck}</div>
      <div className={cn("hidden truncate text-sm md:block", s.newest?.ok === false ? "text-trouble" : "text-muted-foreground")}>{s.newest ? `${s.newest.reply}, ${hm(s.newest.at)}` : ""}</div>
      <div className="col-span-2 text-sm text-muted-foreground md:hidden">
        {s.arrived} arrived, {s.delivered} delivered
        {s.waiting > 0 && <span className="font-medium text-warn">, {s.waiting} waiting</span>}
        {s.stuck > 0 && <span className="font-semibold text-trouble">, {s.stuck} stuck</span>}
      </div>
    </div>
  );
}

function OutagePanel() {
  const { night, act } = useNight();
  const nav = useNav();
  const outage = night.outages.find((x) => x.id === nav.get("outage"));
  const app = outage ? appOf(night, outage.appId) : undefined;
  if (!outage || !app) return null;
  const s = outageStats(night, outage);
  const over = outage.end !== undefined;
  const stuckIds = s.events.filter((e) => deliveryTo(e, app.id)?.state === "stuck").map((e) => e.id);
  return (
    <Sheet open={nav.get("ev") === null} onOpenChange={(open) => !open && nav.go({ outage: null, ev: null }, "all")}>
      <SheetContent className="w-full overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-xl">
        <SheetHeader className="px-7 pt-7 pr-14">
          <SheetDescription className="text-base">
            {app.name}, {when(outage.start, night.now)} to {over ? hm(outage.end ?? night.now) : "now"}
          </SheetDescription>
          <SheetTitle className="font-heading text-4xl leading-10 font-bold tracking-tight text-balance">
            {over ? (s.stuck > 0 ? `${s.delivered} of ${s.waited} delivered.` : `All ${s.waited} delivered.`) : `${s.waited} waiting.`}
            {s.stuck > 0 && <span className="text-trouble"> {s.stuck} stuck.</span>}
          </SheetTitle>
        </SheetHeader>
        <div className="space-y-7 px-7 pb-28 text-base leading-7">
          <div className="space-y-2">
            <p>
              {over ? `Every delivery failed for ${span((outage.end ?? night.now) - outage.start)}.` : "Every delivery is failing."}
              {s.customers > 0 && ` The events belong to ${s.noEmail > 0 ? "at least " : ""}${s.customers} customer${s.customers === 1 ? "" : "s"}.`}
            </p>
            <CodeNote outage={outage} />
            <p className="text-muted-foreground">
              Last reply from the app: {outage.lastReply}. {emailLine(night, outage)}
            </p>
          </div>
          {(stuckIds.length > 0 || !over) && (
            <div className="flex flex-wrap gap-3">
              {stuckIds.length > 0 && (
                <Resend ids={stuckIds} appId={app.id} className={cn(BIG, "bg-trouble font-semibold text-black hover:bg-trouble/85")}>
                  Re-send {stuckIds.length} stuck
                </Resend>
              )}
              {!over && (
                <Button variant="outline" className={BIG} onClick={() => act({ type: "tryNow", appId: app.id })}>
                  Try now
                </Button>
              )}
            </div>
          )}
          <ol className="relative ml-1.5 space-y-4 border-l-2 border-foreground/15 pl-6 text-[15px] leading-6">
            {outage.steps.map((step, i) => (
              <li key={i} className="relative">
                <span className="absolute top-1.5 -left-[1.85rem] size-3 rounded-full bg-foreground ring-4 ring-popover" />
                <time className="block text-sm font-medium text-muted-foreground tabular-nums">{hms(step.at)}</time>
                {step.text}
              </li>
            ))}
          </ol>
          <div>
            <div className="flex items-baseline justify-between">
              <h3 className="font-heading text-xl font-semibold">Events</h3>
              <Link href={nav.href({ view: "events", outageId: outage.id })} className="text-sm underline underline-offset-4">
                Open all {s.waited} in Events
              </Link>
            </div>
            <ul className="mt-2 text-sm">
              {s.events.slice(0, 40).map((ev) => {
                const state = deliveryTo(ev, app.id)?.state ?? "delivered";
                return (
                  <li key={ev.id}>
                    <Link href={nav.href({ ev: ev.id }, "all")} className="-mx-3 grid grid-cols-[3rem_1fr_auto] items-center gap-x-3 rounded-full px-3 py-1.5 hover:bg-muted">
                      <span className="text-muted-foreground tabular-nums">{hm(ev.receivedAt)}</span>
                      <span className="min-w-0 truncate">
                        {ev.title} <span className="text-muted-foreground">{who(ev)}</span>
                      </span>
                      {state === "delivered" ? (
                        <span className="text-muted-foreground">Delivered</span>
                      ) : (
                        <span className={cn("rounded-full px-2.5 font-semibold text-black", state === "stuck" ? "bg-trouble" : "bg-warn")}>{state === "stuck" ? "Stuck" : state === "held" ? "Waiting" : "Sending again"}</span>
                      )}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
