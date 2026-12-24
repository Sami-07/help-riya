"use client";

// PROTOTYPE look "Instrument": a measuring instrument. Square, ruled, dense, numbers in a fixed-width font,
// and one strip of the last 24 hours under the headline that shows the night before you read a word.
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
import { Bar, dayScale, failingCopy, handledCopy, pairStats, pausedCopy, range, Search, stuckCopy, useHome } from "./shared";

const HATCH = "bg-[repeating-linear-gradient(135deg,var(--trouble)_0_2px,transparent_2px_6px)]";
const SOLID = "bg-trouble text-trouble-foreground hover:bg-trouble/85";

export function Instrument() {
  const { night } = useNight();
  const nav = useNav();
  const view = nav.get("view") ?? "home";
  const item = (active: boolean) => cn("flex items-center gap-2 border-l-2 px-4 py-1.5 whitespace-nowrap hover:bg-muted", active ? "border-foreground bg-muted" : "border-transparent text-muted-foreground");
  const label = "mt-6 hidden px-4 pb-1 font-mono text-xs text-muted-foreground/70 md:block";
  return (
    <div className="min-h-screen md:grid md:grid-cols-[12rem_1fr]">
      <aside className="border-b py-3 md:min-h-screen md:border-r md:border-b-0">
        <div className="px-4 font-mono text-sm font-semibold tracking-tight">catchup</div>
        <nav className="mt-3 flex overflow-x-auto text-sm md:block">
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
          {night.apps.length > 0 && <div className={label}>apps</div>}
          {night.apps.map((app) => {
            const tone = appStatus(night, app).tone;
            return (
              <Link key={app.id} href={nav.href({ view: "app", id: app.id })} className={item(view === "app" && nav.get("id") === app.id)}>
                <span className="truncate">{app.name}</span>
                {tone !== "ok" && <span className="ml-auto font-mono text-xs text-trouble">{tone === "failing" ? "failing" : "paused"}</span>}
              </Link>
            );
          })}
          {night.apps.length > 0 && <div className={label}>senders</div>}
          {night.apps.length > 0 &&
            SENDERS.map((sender) => {
              const last = lastEventFrom(night, sender);
              return (
                <div key={sender} className="hidden items-baseline justify-between gap-2 px-4 py-1.5 text-muted-foreground md:flex">
                  {sender}
                  <span className="font-mono text-xs">{last ? ago(last, night.now).replace(" minutes", " min").replace(" hours", " h") : "no events"}</span>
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
            <div className="flex items-center gap-4 border-b px-5 py-2">
              <span className="hidden font-mono text-xs text-muted-foreground sm:block">
                {date(night.now)}, {hm(night.now)}
              </span>
              <Search className="w-full sm:ml-auto sm:w-72" />
            </div>
            <main className="px-5 py-6">{view === "events" ? <Events /> : view === "app" ? <AppView /> : <Home />}</main>
          </>
        )}
      </div>
      <OutagePanel />
      <EventPanel />
    </div>
  );
}

function Block({ label, time, trouble, title, children }: { label: string; time?: string; trouble?: boolean; title: string; children: ReactNode }) {
  return (
    <section className="grid gap-x-6 gap-y-1 border-t py-5 md:grid-cols-[10rem_minmax(0,44rem)]">
      <div className="font-mono text-xs leading-6">
        <div className={trouble ? "font-semibold text-trouble" : "text-muted-foreground"}>{label}</div>
        {time && <div className="text-muted-foreground">{time}</div>}
      </div>
      <div>
        <h2 className="text-lg leading-6 font-semibold">{title}</h2>
        <div className="mt-2 space-y-1.5 text-sm leading-6">{children}</div>
      </div>
    </section>
  );
}

function Home() {
  const { night, o, headline, sub, links } = useHome();
  const { act } = useNight();
  return (
    <div className="max-w-[68rem]">
      <h1 className="text-4xl leading-[1.1] font-semibold tracking-tight text-balance sm:text-[2.75rem]">{headline}</h1>
      <p className="mt-2 text-base text-muted-foreground">{sub}</p>

      <Strip />

      <div className="border-b">
        {o.stuckByApp.map(({ app, events }) => {
          const c = stuckCopy(night, app, events);
          return (
            <Block key={app.id} label="needs you" trouble title={c.title}>
              <p>{c.body}</p>
              <ul>
                {events.slice(0, 5).map((ev) => (
                  <li key={ev.id} className="grid grid-cols-[3.25rem_1fr] gap-x-2">
                    <span className="font-mono text-xs leading-6 text-muted-foreground">{hm(ev.receivedAt)}</span>
                    <span>
                      <Link href={links.event(ev.id)} className="underline underline-offset-2">
                        {ev.title}
                      </Link>
                      <span className="text-muted-foreground"> {who(ev)}</span>
                    </span>
                  </li>
                ))}
              </ul>
              <div className="flex flex-wrap items-center gap-2 pt-2">
                <Resend ids={events.map((e) => e.id)} appId={app.id} size="lg" className={cn("px-4", SOLID)}>
                  {c.button}
                </Resend>
                <Link href={links.stuck} className={cn(buttonVariants({ variant: "outline", size: "lg" }), "px-4")}>
                  Look at them first
                </Link>
                {c.told && <span className="pl-2 text-xs text-muted-foreground">{c.told}</span>}
              </div>
            </Block>
          );
        })}

        {o.paused.map(({ app, waiting }) => {
          const c = pausedCopy(night, app, waiting);
          return (
            <Block key={app.id} label="needs you" time={`since ${when(app.pausedByYouAt ?? night.now, night.now)}`} trouble title={c.title}>
              <p>{c.body}</p>
              <div className="pt-2">
                <Button size="lg" className={cn("px-4", SOLID)} onClick={() => act({ type: "resume", appId: app.id })}>
                  {c.button}
                </Button>
              </div>
            </Block>
          );
        })}

        {o.failing.map((outage) => {
          const c = failingCopy(night, outage);
          return (
            <Block key={outage.id} label="failing now" time={`since ${when(outage.start, night.now)}`} trouble title={c.title}>
              <p>{c.body}</p>
              <p>{c.last}</p>
              <CodeNote outage={outage} />
              <div className="flex flex-wrap gap-2 pt-2">
                <Button size="lg" variant="outline" className="px-4" onClick={() => act({ type: "tryNow", appId: outage.appId })}>
                  Try now
                </Button>
                <Link href={links.outage(outage.id)} className={cn(buttonVariants({ variant: "outline", size: "lg" }), "px-4")}>
                  See what is happening
                </Link>
              </div>
              {c.pressed && <p className="text-xs text-muted-foreground">{c.pressed}</p>}
            </Block>
          );
        })}

        {o.handled.map(({ app, outages }) => {
          const c = handledCopy(night, app, outages);
          return (
            <Block key={app.id} label="handled" time={c.only ? range(night, c.only) : `${outages.length} failures`} title={c.title}>
              <p>{c.body}</p>
              {c.only && <CodeNote outage={c.only} short />}
              {c.foot && <p className="text-muted-foreground">{c.foot}</p>}
              {c.only && (
                <Link href={links.outage(c.only.id)} className="inline-block underline underline-offset-2">
                  See what happened, minute by minute
                </Link>
              )}
              {c.rows.length > 0 && (
                <ul className="mt-2 border-t font-mono text-xs">
                  {c.rows.map((row) => (
                    <li key={row.id}>
                      <Link href={links.outage(row.id)} className="grid grid-cols-[1fr_auto] gap-x-4 border-b px-1 py-1.5 hover:bg-muted sm:grid-cols-[12rem_6rem_1fr]">
                        <span>{row.range}</span>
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
      </div>

      <Apps />
    </div>
  );
}

// The night in one strip: one lane per app, a block for every time its deliveries failed.
function Strip() {
  const { night, links } = useHome();
  const { pct, hours, six } = dayScale(night.now);
  const failures = night.outages.length;
  return (
    <section className="mt-7 mb-7 border bg-card">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 border-b px-3 py-1.5 font-mono text-xs text-muted-foreground">
        <span>last 24 hours</span>
        <span>
          {failures === 0 ? "no failed delivery" : <span className="text-trouble">{failures === 1 ? "1 failure" : `${failures} failures`}</span>}
          {night.apps.some((a) => a.pausedByYouAt !== undefined) && <span className="text-trouble">, 1 app paused by you</span>}
        </span>
      </div>
      <div className="px-3 pt-3 pb-1">
        {night.apps.map((app) => {
          const outages = night.outages.filter((x) => x.appId === app.id);
          return (
            <div key={app.id} className="grid items-center gap-x-3 pb-2 sm:grid-cols-[9rem_1fr]">
              <Link href={links.app(app.id)} className="truncate text-sm hover:underline">
                {app.name}
              </Link>
              <Bar night={night} app={app} outages={outages} pct={pct} className="h-7 bg-track" gap="inset-y-0 bg-trouble hover:brightness-125" paused={cn("inset-y-0", HATCH)} />
            </div>
          );
        })}
        <div className="grid gap-x-3 sm:grid-cols-[9rem_1fr]">
          <div />
          <div className="relative h-6 font-mono text-[11px] text-muted-foreground">
            {hours.map((t) => (
              <span key={t} className="absolute top-0 h-1 border-l" style={{ left: pct(t) }} />
            ))}
            {six.map((t) => (
              <span key={t} className="absolute top-0 h-2 -translate-x-px border-l border-foreground/40 pl-1 leading-6" style={{ left: pct(t) }}>
                {hm(t)}
              </span>
            ))}
            <span className="absolute right-0 leading-6">now</span>
          </div>
        </div>
      </div>
    </section>
  );
}

const ROW = "grid grid-cols-[5rem_1fr] items-center gap-x-3 px-3 md:grid-cols-[6rem_minmax(10rem,1fr)_4rem_4.5rem_4rem_3.5rem_10rem]";

function Apps() {
  const { night, links } = useHome();
  const { pct } = dayScale(night.now);
  const num = "hidden text-right md:block";
  return (
    <section className="mt-8">
      <h2 className="text-base font-semibold">Your apps, by sender</h2>
      <div className="mt-2 border text-sm">
        <div className={cn(ROW, "border-b py-1.5 font-mono text-xs text-muted-foreground")}>
          <div>from</div>
          <div>last 24 hours</div>
          <div className={num}>arrived</div>
          <div className={num}>delivered</div>
          <div className={num}>waiting</div>
          <div className={num}>stuck</div>
          <div className="hidden md:block">last reply</div>
        </div>
        {night.apps.map((app) => {
          const status = appStatus(night, app);
          return (
            <div key={app.id} className="border-b last:border-b-0">
              <div className="flex flex-wrap items-baseline gap-x-3 bg-muted/60 px-3 py-1.5">
                <Link href={links.app(app.id)} className="font-semibold hover:underline">
                  {app.name}
                </Link>
                <span className={cn("font-mono text-xs", status.tone === "ok" ? "text-muted-foreground" : "text-trouble")}>{status.text}</span>
                <span className="ml-auto max-w-full truncate font-mono text-xs text-muted-foreground">{app.url}</span>
              </div>
              {app.senders.map((sender) => (
                <Pair key={sender} app={app} sender={sender} pct={pct} />
              ))}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function Pair({ app, sender, pct }: { app: App; sender: SenderName; pct: (t: number) => string }) {
  const { night, links } = useHome();
  const s = pairStats(night, app, sender);
  const num = "hidden text-right font-mono text-[13px] md:block";
  return (
    <div className={cn(ROW, "relative border-t py-1.5 hover:bg-muted/50")}>
      <Link href={links.pair(app.id, sender)} title={`See the events from ${sender} to ${app.name}`} className="after:absolute after:inset-0">
        {sender}
      </Link>
      <Bar night={night} app={app} outages={s.gaps} pct={pct} className="h-3 bg-track" gap="inset-y-0 bg-trouble hover:brightness-125" paused={cn("inset-y-0", HATCH)} />
      <div className={num}>{s.arrived}</div>
      <div className={num}>{s.delivered}</div>
      <div className={cn(num, s.waiting > 0 ? "font-semibold text-trouble" : "text-muted-foreground/50")}>{s.waiting}</div>
      <div className={cn(num, s.stuck > 0 ? "justify-self-end bg-trouble px-1.5 font-bold text-trouble-foreground" : "text-muted-foreground/50")}>{s.stuck}</div>
      <div className={cn("hidden truncate font-mono text-xs md:block", s.newest?.ok === false ? "text-trouble" : "text-muted-foreground")}>{s.newest ? `${s.newest.reply}, ${hm(s.newest.at)}` : ""}</div>
      <div className="col-span-2 font-mono text-xs text-muted-foreground md:hidden">
        {s.arrived} arrived, {s.delivered} delivered
        {s.waiting > 0 && <span className="text-trouble">, {s.waiting} waiting</span>}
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
  const waiting = s.held + s.retrying;
  const stuckIds = s.events.filter((e) => deliveryTo(e, app.id)?.state === "stuck").map((e) => e.id);
  const share = (n: number) => ({ width: `${(n / Math.max(1, s.waited)) * 100}%` });
  return (
    <Sheet open={nav.get("ev") === null} onOpenChange={(open) => !open && nav.go({ outage: null, ev: null }, "all")}>
      <SheetContent className="w-full gap-0 overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-xl">
        <SheetHeader className="border-b pr-12">
          <SheetDescription className="font-mono text-xs">
            {app.name} · {range(night, outage)}
          </SheetDescription>
          <SheetTitle className="text-xl leading-7 font-semibold">{over ? `Every delivery failed for ${span((outage.end ?? night.now) - outage.start)}.` : "Every delivery is failing."}</SheetTitle>
        </SheetHeader>
        <div className="space-y-5 px-4 pt-4 pb-28 text-sm leading-6">
          <div>
            <div className="flex h-7 w-full bg-track">
              <div className="bg-foreground/70" style={share(s.delivered)} title={`${s.delivered} delivered`} />
              <div className={HATCH} style={share(waiting)} title={`${waiting} waiting`} />
              <div className="bg-trouble" style={share(s.stuck)} title={`${s.stuck} stuck`} />
            </div>
            <div className="mt-1.5 flex flex-wrap gap-x-5 font-mono text-xs">
              <span>
                {s.waited} {over ? "waited" : "waiting"}
              </span>
              <span>{s.delivered} delivered</span>
              {s.stuck > 0 && <span className="font-semibold text-trouble">{s.stuck} stuck</span>}
              <span className="text-muted-foreground">
                {s.noEmail > 0 ? `${s.customers}+` : s.customers} customer{s.customers === 1 ? "" : "s"}
              </span>
            </div>
          </div>
          <div className="space-y-1">
            <CodeNote outage={outage} />
            <p className="text-muted-foreground">
              Last reply from the app: {outage.lastReply}. {emailLine(night, outage)}
            </p>
          </div>
          {(stuckIds.length > 0 || !over) && (
            <div className="flex flex-wrap gap-2">
              {stuckIds.length > 0 && (
                <Resend ids={stuckIds} appId={app.id} size="lg" className={cn("px-4", SOLID)}>
                  Re-send {stuckIds.length} stuck
                </Resend>
              )}
              {!over && (
                <Button size="lg" variant="outline" className="px-4" onClick={() => act({ type: "tryNow", appId: app.id })}>
                  Try now
                </Button>
              )}
            </div>
          )}
          <ol className="border-t">
            {outage.steps.map((step, i) => (
              <li key={i} className="grid grid-cols-[4.5rem_1fr] gap-x-2 border-b py-1.5">
                <time className="font-mono text-xs leading-6 text-muted-foreground">{hms(step.at)}</time>
                <span>{step.text}</span>
              </li>
            ))}
          </ol>
          <div>
            <div className="mb-1 flex items-baseline justify-between">
              <h3 className="font-semibold">Events</h3>
              <Link href={nav.href({ view: "events", outageId: outage.id })} className="text-xs underline underline-offset-2">
                Open all {s.waited} in Events
              </Link>
            </div>
            <ul className="border-t text-xs">
              {s.events.slice(0, 40).map((ev) => {
                const state = deliveryTo(ev, app.id)?.state ?? "delivered";
                return (
                  <li key={ev.id}>
                    <Link href={nav.href({ ev: ev.id }, "all")} className="grid grid-cols-[2.75rem_1fr_auto] gap-x-2 border-b py-1 hover:bg-muted sm:grid-cols-[2.75rem_1fr_11rem_4.5rem]">
                      <span className="font-mono text-muted-foreground">{hm(ev.receivedAt)}</span>
                      <span className="truncate">{ev.title}</span>
                      <span className="hidden truncate text-muted-foreground sm:block">{who(ev)}</span>
                      <span className={cn("text-right font-mono", state === "delivered" ? "text-muted-foreground" : "font-semibold text-trouble")}>
                        {state === "delivered" ? "delivered" : state === "stuck" ? "stuck" : state === "held" ? "waiting" : "sending"}
                      </span>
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
