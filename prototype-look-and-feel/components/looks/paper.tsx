"use client";

// PROTOTYPE look "Paper": a calm note from a colleague. A serif for the sentences, warm dark paper,
// and one colour, ochre, that appears only where something is wrong.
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

const BIG = "h-10 px-4 text-[15px]";
const UNDER = "underline decoration-foreground/30 underline-offset-4 hover:decoration-foreground";

export function Paper() {
  const { night } = useNight();
  const nav = useNav();
  const view = nav.get("view") ?? "home";
  const item = (active: boolean) => cn("block py-1 whitespace-nowrap hover:text-foreground", active ? "text-foreground" : "text-muted-foreground");
  return (
    <div className="min-h-screen md:grid md:grid-cols-[13rem_1fr]">
      <aside className="px-6 pt-6 pb-2 md:min-h-screen md:pb-6">
        <div className="font-heading text-2xl italic">Catchup</div>
        <nav className="mt-4 flex gap-x-5 overflow-x-auto text-[15px] md:mt-8 md:block">
          <Link href={nav.href({})} className={item(view === "home")}>
            Home
          </Link>
          <Link href={nav.href({ view: "events" })} className={item(view === "events")}>
            Events
          </Link>
          <span className="block py-1 text-muted-foreground/50" title="Not in this round of the prototype">
            Test
          </span>
          <span className="block py-1 text-muted-foreground/50" title="Not in this round of the prototype">
            Messages
          </span>
          {night.apps.length > 0 && <div className="mt-8 hidden font-heading text-sm text-muted-foreground italic md:block">Apps</div>}
          {night.apps.map((app) => {
            const status = appStatus(night, app);
            return (
              <Link key={app.id} href={nav.href({ view: "app", id: app.id })} className={cn(item(view === "app" && nav.get("id") === app.id), "md:whitespace-normal")}>
                {app.name}
                {status.tone !== "ok" && <span className="block text-xs text-trouble">{status.tone === "failing" ? "failing now" : "paused by you"}</span>}
              </Link>
            );
          })}
          {night.apps.length > 0 && <div className="mt-8 hidden font-heading text-sm text-muted-foreground italic md:block">Senders</div>}
          {night.apps.length > 0 &&
            SENDERS.map((sender) => {
              const last = lastEventFrom(night, sender);
              return (
                <div key={sender} className="hidden py-1 text-muted-foreground md:block">
                  {sender}
                  <span className="block text-xs">{last ? `last event ${ago(last, night.now)}` : "no event in the last 24 hours"}</span>
                </div>
              );
            })}
        </nav>
      </aside>
      <div className="min-w-0 px-6 pb-10 md:pt-6 md:pr-10 md:pl-4">
        {night.apps.length === 0 ? (
          <FirstScreen />
        ) : (
          <>
            <Search className="w-full md:ml-auto md:w-72" />
            <main className="mt-8 md:mt-4">{view === "events" ? <Events /> : view === "app" ? <AppView /> : <Home />}</main>
          </>
        )}
      </div>
      <OutagePanel />
      <EventPanel />
    </div>
  );
}

function Block({ label, trouble, title, children }: { label: string; trouble?: boolean; title: string; children: ReactNode }) {
  return (
    <section className={cn("max-w-[42rem]", trouble ? "-mx-5 rounded-md bg-trouble/[0.07] px-5 py-6" : "border-t pt-7")}>
      <div className={cn("font-heading text-[15px] italic", trouble ? "text-trouble" : "text-muted-foreground")}>{label}</div>
      <h2 className="mt-1 font-heading text-2xl leading-8 font-medium">{title}</h2>
      <div className="mt-3 space-y-2 text-[15.5px] leading-7">{children}</div>
    </section>
  );
}

function Home() {
  const { night, o, headline, sub, links } = useHome();
  const { act } = useNight();
  return (
    <div>
      <p className="text-sm text-muted-foreground">
        {date(night.now)}, {hm(night.now)}
      </p>
      <h1 className="mt-3 max-w-[18ch] font-heading text-5xl leading-[1.05] tracking-tight text-balance sm:max-w-none sm:text-6xl">{headline}</h1>
      <p className="mt-4 font-heading text-xl text-muted-foreground">{sub}</p>

      <div className="mt-12 space-y-9">
        {o.stuckByApp.map(({ app, events }) => {
          const c = stuckCopy(night, app, events);
          return (
            <Block key={app.id} label="Needs you" trouble title={c.title}>
              <p>{c.body}</p>
              <ul className="text-[15px]">
                {events.slice(0, 5).map((ev) => (
                  <li key={ev.id}>
                    <Link href={links.event(ev.id)} className={UNDER}>
                      {ev.title}
                    </Link>
                    <span className="text-muted-foreground">
                      , arrived {when(ev.receivedAt, night.now)}, {who(ev)}
                    </span>
                  </li>
                ))}
              </ul>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-3">
                <Resend ids={events.map((e) => e.id)} appId={app.id} className={cn(BIG, "bg-trouble text-trouble-foreground hover:bg-trouble/85")}>
                  {c.button}
                </Resend>
                <Link href={links.stuck} className={cn(buttonVariants({ variant: "ghost" }), BIG, UNDER)}>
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
            <Block key={app.id} label="Needs you" trouble title={c.title}>
              <p>{c.body}</p>
              <div className="pt-3">
                <Button className={cn(BIG, "bg-trouble text-trouble-foreground hover:bg-trouble/85")} onClick={() => act({ type: "resume", appId: app.id })}>
                  {c.button}
                </Button>
              </div>
            </Block>
          );
        })}

        {o.failing.map((outage) => {
          const c = failingCopy(night, outage);
          return (
            <Block key={outage.id} label="Happening now" trouble title={c.title}>
              <p>{c.body}</p>
              <p>{c.last}</p>
              <CodeNote outage={outage} />
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-3">
                <Button variant="outline" className={BIG} onClick={() => act({ type: "tryNow", appId: outage.appId })}>
                  Try now
                </Button>
                <Link href={links.outage(outage.id)} className={cn(buttonVariants({ variant: "ghost" }), BIG, UNDER)}>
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
            <Block key={app.id} label="Handled without you" title={c.title}>
              <p>{c.body}</p>
              {c.only && <CodeNote outage={c.only} short />}
              {c.foot && <p className="text-muted-foreground">{c.foot}</p>}
              {c.only && (
                <Link href={links.outage(c.only.id)} className={cn("inline-block", UNDER)}>
                  See what happened, minute by minute
                </Link>
              )}
              {c.rows.length > 0 && (
                <ul className="pt-1 text-[15px]">
                  {c.rows.map((row) => (
                    <li key={row.id}>
                      <Link href={links.outage(row.id)} className="grid grid-cols-[1fr_auto] gap-x-4 border-t py-1.5 hover:bg-muted/60 sm:grid-cols-[12rem_7rem_1fr]">
                        <span className="tabular-nums">{row.range}</span>
                        <span className="hidden text-muted-foreground sm:block">{row.length}</span>
                        <span className="text-right sm:text-left">
                          {row.waited} waited{row.stuck > 0 ? <span className="text-trouble">, {row.stuck} stuck</span> : ", all delivered"}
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

const ROW = "grid grid-cols-[5rem_1fr] items-center gap-x-4 md:grid-cols-[6rem_minmax(10rem,1fr)_4.5rem_4.5rem_4.5rem_3.5rem_10rem]";

function Apps() {
  const { night, links } = useHome();
  const { pct, six } = dayScale(night.now);
  const num = "hidden text-right tabular-nums md:block";
  return (
    <section className="mt-16 max-w-[64rem]">
      <h2 className="font-heading text-2xl font-medium">Your apps, last 24 hours</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        A line is a sender delivering to an app. <span className="text-trouble">Ochre</span> is a time when every delivery to that app failed.
        {night.apps.some((a) => a.pausedByYouAt !== undefined) && " Stripes are a time you paused the app yourself."}
      </p>
      <div className={cn(ROW, "mt-6 border-b pb-2 text-xs text-muted-foreground")}>
        <div />
        <div className="relative h-4 tabular-nums">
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
          <div key={app.id} className="border-b py-4">
            <div className="flex flex-wrap items-baseline gap-x-3">
              <Link href={links.app(app.id)} className="text-[17px] font-medium hover:underline">
                {app.name}
              </Link>
              <span className={cn("text-sm", status.tone === "ok" ? "text-muted-foreground" : "text-trouble")}>{status.text}</span>
              <span className="ml-auto max-w-full truncate font-mono text-xs text-muted-foreground">{app.url}</span>
            </div>
            {outages.length > 0 && (
              <div className="mt-1 flex flex-wrap gap-x-5 gap-y-1 text-sm">
                {outages.map((x) => {
                  const s = outageStats(night, x);
                  return (
                    <Link key={x.id} href={links.outage(x.id)} className={cn("whitespace-nowrap", UNDER)}>
                      <span className="tabular-nums">{range(night, x)}</span>: {s.waited} waited, {x.end === undefined ? "still failing" : s.stuck > 0 ? <span className="text-trouble">{s.stuck} stuck</span> : "all delivered"}
                    </Link>
                  );
                })}
              </div>
            )}
            <div className="mt-2">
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
  const num = "hidden text-right tabular-nums md:block";
  return (
    <div className={cn(ROW, "relative -mx-2 rounded-sm px-2 py-1.5 text-[15px] hover:bg-muted/60")}>
      <Link href={links.pair(app.id, sender)} title={`See the events from ${sender} to ${app.name}`} className="after:absolute after:inset-0">
        {sender}
      </Link>
      <Bar
        night={night}
        app={app}
        outages={s.gaps}
        pct={pct}
        className="h-4 before:absolute before:inset-x-0 before:top-1/2 before:h-0.5 before:-translate-y-1/2 before:rounded-full before:bg-track"
        gap="inset-y-0 rounded-[2px] bg-trouble hover:brightness-125"
        paused="inset-y-0.5 bg-[repeating-linear-gradient(135deg,var(--trouble)_0_2px,transparent_2px_6px)]"
      />
      <div className={num}>{s.arrived}</div>
      <div className={num}>{s.delivered}</div>
      <div className={cn(num, s.waiting > 0 ? "font-medium text-trouble" : "text-muted-foreground/60")}>{s.waiting}</div>
      <div className={cn(num, s.stuck > 0 ? "font-semibold text-trouble" : "text-muted-foreground/60")}>{s.stuck}</div>
      <div className={cn("hidden truncate text-sm md:block", s.newest?.ok === false ? "text-trouble" : "text-muted-foreground")}>{s.newest ? `${s.newest.reply}, ${hm(s.newest.at)}` : ""}</div>
      <div className="col-span-2 text-sm text-muted-foreground md:hidden">
        {s.arrived} arrived, {s.delivered} delivered
        {s.waiting > 0 && <span className="text-trouble">, {s.waiting} waiting</span>}
        {s.stuck > 0 && <span className="font-medium text-trouble">, {s.stuck} stuck</span>}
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
          <SheetDescription className="font-heading text-[15px] italic">
            {app.name}, {when(outage.start, night.now)} to {over ? hm(outage.end ?? night.now) : "now"}
          </SheetDescription>
          <SheetTitle className="font-heading text-3xl leading-9 font-medium text-balance">
            {over ? `Every delivery failed for ${span((outage.end ?? night.now) - outage.start)}.` : "Every delivery is failing."}
          </SheetTitle>
        </SheetHeader>
        <div className="space-y-6 px-7 pb-28 text-[15px] leading-7">
          <div className="space-y-2">
            <p className="text-[17px]">
              {s.waited} events {over ? "waited" : "are waiting"}. {s.delivered} {s.delivered === 1 ? "was" : "were"} delivered
              {s.stuck > 0 ? (
                <>
                  , <span className="font-medium text-trouble">{s.stuck} {s.stuck === 1 ? "is" : "are"} stuck</span>
                </>
              ) : null}
              .{s.customers > 0 && ` They belong to ${s.noEmail > 0 ? "at least " : ""}${s.customers} customer${s.customers === 1 ? "" : "s"}.`}
            </p>
            <CodeNote outage={outage} />
            <p className="text-muted-foreground">
              Last reply from the app: {outage.lastReply}. {emailLine(night, outage)}
            </p>
          </div>
          {(stuckIds.length > 0 || !over) && (
            <div className="flex flex-wrap gap-3">
              {stuckIds.length > 0 && (
                <Resend ids={stuckIds} appId={app.id} className={cn(BIG, "bg-trouble text-trouble-foreground hover:bg-trouble/85")}>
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
          <div>
            <h3 className="font-heading text-lg italic">Minute by minute</h3>
            <ol className="mt-1">
              {outage.steps.map((step, i) => (
                <li key={i} className="grid grid-cols-[4.75rem_1fr] gap-x-3 border-t py-2 leading-6">
                  <time className="text-sm text-muted-foreground tabular-nums">{hms(step.at)}</time>
                  <span>{step.text}</span>
                </li>
              ))}
            </ol>
          </div>
          <div>
            <div className="flex items-baseline justify-between">
              <h3 className="font-heading text-lg italic">The events</h3>
              <Link href={nav.href({ view: "events", outageId: outage.id })} className={cn("text-sm", UNDER)}>
                Open all {s.waited} in Events
              </Link>
            </div>
            <ul className="mt-1 text-sm">
              {s.events.slice(0, 40).map((ev) => {
                const state = deliveryTo(ev, app.id)?.state ?? "delivered";
                return (
                  <li key={ev.id}>
                    <Link href={nav.href({ ev: ev.id }, "all")} className="grid grid-cols-[3rem_1fr_auto] gap-x-3 border-t py-1.5 hover:bg-muted/60">
                      <span className="text-muted-foreground tabular-nums">{hm(ev.receivedAt)}</span>
                      <span className="min-w-0">
                        <span className="block truncate">{ev.title}</span>
                        <span className="block truncate text-xs text-muted-foreground">{who(ev)}</span>
                      </span>
                      <span className={state === "delivered" ? "text-muted-foreground" : "font-medium text-trouble"}>
                        {state === "delivered" ? "Delivered" : state === "stuck" ? "Stuck" : state === "held" ? "Waiting" : "Sending again"}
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
