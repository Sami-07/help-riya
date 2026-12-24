"use client";

// Variant C, "The inbox": a list on the left sorted by whether it needs Riya, the selected thing on the
// right. Nothing opens a new page or a panel: a failure is a timeline, and each event unfolds in place.
import { useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowLeft, ChevronDown, ChevronRight } from "lucide-react";
import { cn } from "cn";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  appOf, appStatus, customersPhrase, deliveryTo, emailLine, filterEvents, lastEventFrom, outageStats, overview, sendersPhrase, storyStats, worst,
  SENDERS, type App, type Ev, type Outage,
} from "@/lib/night";
import { ago, hm, hms, span, when } from "@/lib/time";
import { AppSettings, CodeNote, FirstScreen, Headers, History, Payload, Resend, StateWord, who } from "./bits";
import { useNav, useNight } from "./store";

type Tone = "needs" | "now" | "handled" | "plain";
const EDGE: Record<Tone, string> = { needs: "bg-red-500", now: "bg-amber-500", handled: "bg-emerald-500", plain: "bg-transparent" };

export function VariantC() {
  const { night } = useNight();
  const nav = useNav();
  const o = overview(night);
  const needs = [
    ...o.stuckByApp.map(({ app, events }) => ({
      key: `stuck:${app.id}`,
      title: `${events.length} event${events.length === 1 ? "" : "s"} stuck`,
      sub: `on the way to ${app.name}`,
    })),
    ...o.paused.map(({ app, waiting }) => ({
      key: `paused:${app.id}`,
      title: `${app.name} is paused by you`,
      sub: `since ${when(app.pausedByYouAt ?? night.now, night.now)}, ${waiting} waiting`,
    })),
  ];
  const now = o.failing.map((outage) => ({
    key: `outage:${outage.id}`,
    title: `${appOf(night, outage.appId)?.name} is failing`,
    sub: `since ${when(outage.start, night.now)}, ${outageStats(night, outage).waited} waiting`,
  }));
  const handled = o.handled.map(({ app, outages }) => {
    const s = storyStats(night, outages);
    const [only] = outages;
    return {
      key: `story:${app.id}`,
      title: outages.length === 1 && only ? `${app.name} failed for ${span((only.end ?? night.now) - only.start)}` : `${app.name} failed ${outages.length} times`,
      sub:
        (outages.length === 1 && only ? `${when(only.start, night.now)} to ${hm(only.end ?? night.now)}, ` : `${span(s.downFor)} in total, `) +
        (s.stuck + s.held === 0 ? `all ${s.waited} delivered` : `${s.delivered} of ${s.waited} delivered`),
    };
  });
  const first = needs[0] ?? now[0] ?? handled[0];
  const sel = nav.get("sel");
  const shown = sel ?? first?.key ?? "clear";

  if (night.apps.length === 0) {
    return (
      <div>
        <div className="border-b px-4 py-3 font-semibold tracking-tight">Catchup</div>
        <FirstScreen />
      </div>
    );
  }

  const item = (it: { key: string; title: string; sub: string }, tone: Tone) => (
    <Link
      key={it.key}
      href={nav.href({ sel: it.key })}
      className={cn("relative block py-2.5 pr-3 pl-5 hover:bg-muted/60", shown === it.key && "bg-muted")}
      aria-current={shown === it.key}
    >
      <span className={cn("absolute inset-y-2 left-2 w-0.5 rounded", EDGE[tone])} />
      <span className="block text-sm font-medium">{it.title}</span>
      <span className="block text-xs text-muted-foreground">{it.sub}</span>
    </Link>
  );
  const heading = (text: string, count?: number, bad?: boolean) => (
    <div className="flex items-center justify-between px-5 pt-5 pb-1 text-xs font-semibold tracking-wider text-muted-foreground uppercase">
      {text}
      {count !== undefined && <span className={cn("rounded-full px-1.5 tabular-nums", bad ? "bg-red-500 text-white" : "bg-muted")}>{count}</span>}
    </div>
  );

  return (
    <div className="md:grid md:grid-cols-[21rem_1fr]">
      <aside className={cn("border-r md:sticky md:top-0 md:block md:h-screen md:overflow-y-auto", sel && "hidden")}>
        <div className="flex items-center gap-3 border-b px-5 py-3">
          <Link href={nav.href({})} className="font-semibold tracking-tight">
            Catchup
          </Link>
          <form
            className="flex-1"
            onSubmit={(e) => {
              e.preventDefault();
              const q = new FormData(e.currentTarget).get("q");
              nav.go({ sel: "events", q: typeof q === "string" ? q : "" });
            }}
          >
            <Input name="q" defaultValue={nav.get("q") ?? ""} placeholder="Find an email, order, ID" aria-label="Search events" />
          </form>
        </div>
        {heading("Needs you", needs.length, needs.length > 0)}
        {needs.length === 0 ? <p className="px-5 pb-2 text-sm">Nothing. You&apos;re all caught up.</p> : needs.map((it) => item(it, "needs"))}
        {now.length > 0 && heading("Happening now", now.length)}
        {now.map((it) => item(it, "now"))}
        {handled.length > 0 && heading("Handled without you", handled.length)}
        {handled.map((it) => item(it, "handled"))}
        {heading("Everything")}
        {item({ key: "events", title: "All events", sub: `${night.events.length} in the last 24 hours` }, "plain")}
        {night.apps.map((app) => item({ key: `app:${app.id}`, title: app.name, sub: appStatus(night, app).text }, "plain"))}
        <div className="px-5 pt-3 pb-6 text-xs text-muted-foreground">
          {SENDERS.map((sender) => {
            const last = lastEventFrom(night, sender);
            return (
              <div key={sender}>
                {sender}: {last ? `last event ${ago(last, night.now)}` : "no event in the last 24 hours"}
              </div>
            );
          })}
          <div className="mt-2 opacity-60">Test and Messages are not in this round of the prototype.</div>
        </div>
      </aside>
      <main className={cn("min-w-0 px-5 py-6 md:block md:px-10 md:py-8", !sel && "hidden")}>
        <Link href={nav.href({})} className="mb-4 inline-flex items-center gap-1.5 text-sm text-muted-foreground md:hidden">
          <ArrowLeft className="size-4" />
          Inbox
        </Link>
        <div className="max-w-3xl">
          <Detail k={shown} />
        </div>
      </main>
    </div>
  );
}

function Detail({ k }: { k: string }) {
  const { night, act } = useNight();
  const nav = useNav();
  const [kind, id = ""] = k.split(":");
  const app = appOf(night, id);

  if (kind === "clear") {
    return (
      <div className="py-10">
        <H1>You&apos;re all caught up.</H1>
        <Lead>All {night.events.length} events from the last 24 hours were delivered. No app failed, and nothing is waiting.</Lead>
      </div>
    );
  }
  if (kind === "events") return <AllEvents />;
  if (kind === "app" && app) return <AppDetail app={app} />;

  if (kind === "stuck" && app) {
    const events = night.events.filter((e) => deliveryTo(e, app.id)?.state === "stuck");
    const told = night.messages.find((m) => m.subject.includes("stuck"));
    if (events.length === 0) return <Done text={`Nothing is stuck on the way to ${app.name} any more.`} />;
    return (
      <div>
        <Kicker tone="needs">Needs you</Kicker>
        <H1>
          {events.length} event{events.length === 1 ? " is" : "s are"} stuck on the way to {app.name}
        </H1>
        <Lead>
          {events.length === 1 ? "It" : "Each"} failed 5 times while the rest of the app was working, so we stopped trying. Open one to see what the app sent back.
          {told && ` We emailed you at ${hm(told.at)}.`}
        </Lead>
        <div className="mt-4">
          <Resend ids={events.map((e) => e.id)} appId={app.id} size="lg">
            Re-send {events.length === 1 ? "it" : `all ${events.length}`}
          </Resend>
        </div>
        <Rows events={events} appId={app.id} openFirst />
      </div>
    );
  }

  if (kind === "paused" && app) {
    if (app.pausedByYouAt === undefined) return <Done text={`${app.name} is no longer paused.`} />;
    const events = night.events.filter((e) => deliveryTo(e, app.id)?.state === "held");
    return (
      <div>
        <Kicker tone="needs">Needs you</Kicker>
        <H1>
          You paused {app.name} at {when(app.pausedByYouAt, night.now)}
        </H1>
        <Lead>
          {events.length} event{events.length === 1 ? " is" : "s are"} waiting. We send it nothing, not even a test, until you press Resume.
        </Lead>
        <div className="mt-4">
          <Button size="lg" onClick={() => act({ type: "resume", appId: app.id })}>
            Resume and send {events.length === 1 ? "it" : `all ${events.length}`}
          </Button>
        </div>
        <Rows events={events} appId={app.id} />
      </div>
    );
  }

  if (kind === "outage") {
    const outage = night.outages.find((x) => x.id === id);
    if (!outage) return <Done text="That failure is not in this login." />;
    if (outage.end !== undefined) {
      return (
        <div>
          <Done text={`${appOf(night, outage.appId)?.name} is answering again. Everything that was waiting has been sent.`} />
          <Timeline outage={outage} />
        </div>
      );
    }
    const s = outageStats(night, outage);
    return (
      <div>
        <Kicker tone="now">Happening now. Nothing needs you yet</Kicker>
        <H1>{appOf(night, outage.appId)?.name} is failing</H1>
        <Lead>{emailLine(night, outage)}</Lead>
        <Lead>
          {s.waited} event{s.waited === 1 ? " is" : "s are"} waiting: {sendersPhrase(s.bySender)}. Nothing is lost. When the app answers, we send everything that is waiting.
        </Lead>
        <div className="mt-4">
          <Button size="lg" variant="outline" onClick={() => act({ type: "tryNow", appId: outage.appId })}>
            Try now
          </Button>
        </div>
        <Timeline outage={outage} />
      </div>
    );
  }

  if (kind === "story" && app) {
    const outages = night.outages.filter((x) => x.appId === app.id && x.end !== undefined);
    const s = storyStats(night, outages);
    const [only] = outages;
    if (outages.length === 1 && only) {
      return (
        <div>
          <Kicker tone="handled">Handled without you</Kicker>
          <H1>
            {app.name} failed every delivery for {span((only.end ?? night.now) - only.start)}
          </H1>
          <Lead>
            {when(only.start, night.now)} to {hm(only.end ?? night.now)}. {s.stuck + s.held === 0 ? `All ${s.waited} waiting events were delivered.` : `${s.delivered} of ${s.waited} waiting events were delivered.`}{" "}
            {emailLine(night, only)}
          </Lead>
          <Timeline outage={only} />
        </div>
      );
    }
    return (
      <div>
        <Kicker tone="handled">Handled without you</Kicker>
        <H1>
          {app.name} failed {outages.length} times, for {span(s.downFor)} in total
        </H1>
        <Lead>
          {s.waited} events waited. {s.stuck + s.held === 0 ? "Every one was delivered" : `${s.delivered} were delivered`} once the app answered again. They belong to {s.customers} customers. No
          email was sent, because no failure lasted your {app.waitMinutes} minutes.
        </Lead>
        <div className="mt-6 divide-y border-y">
          {outages.map((outage) => (
            <details key={outage.id} className="group py-1">
              <summary className="flex cursor-pointer list-none items-center gap-3 py-2 text-sm">
                <ChevronRight className="size-4 group-open:rotate-90" />
                <span className="font-mono text-xs">
                  {when(outage.start, night.now)} to {hm(outage.end ?? night.now)}
                </span>
                <span>{span((outage.end ?? night.now) - outage.start)}</span>
                <span className="ml-auto text-muted-foreground">{outageStats(night, outage).waited} events waited</span>
              </summary>
              <div className="pb-4 pl-7">
                <Timeline outage={outage} />
              </div>
            </details>
          ))}
        </div>
      </div>
    );
  }
  return <Done text="That is not in this login." />;

  function Done({ text }: { text: string }) {
    return (
      <div className="py-6">
        <Kicker tone="handled">Taken care of</Kicker>
        <H1>{text}</H1>
        <Link href={nav.href({})} className="mt-4 inline-block underline underline-offset-4">
          Back to the top of the inbox
        </Link>
      </div>
    );
  }
}

const KICK: Record<Tone, string> = { needs: "text-red-400", now: "text-amber-400", handled: "text-emerald-400", plain: "text-muted-foreground" };
const Kicker = ({ tone, children }: { tone: Tone; children: ReactNode }) => (
  <div className={cn("mb-2 text-xs font-semibold tracking-wider uppercase", KICK[tone])}>{children}</div>
);
const H1 = ({ children }: { children: ReactNode }) => <h1 className="text-2xl leading-tight font-semibold tracking-tight text-balance sm:text-3xl">{children}</h1>;
const Lead = ({ children }: { children: ReactNode }) => <p className="mt-3 text-[15px] leading-7">{children}</p>;

function Timeline({ outage }: { outage: Outage }) {
  const { night } = useNight();
  const s = outageStats(night, outage);
  const over = outage.end !== undefined;
  const order = { stuck: 0, held: 1, retrying: 2, delivered: 3 };
  const events = [...s.events].sort(
    (a, b) => order[deliveryTo(a, outage.appId)?.state ?? "delivered"] - order[deliveryTo(b, outage.appId)?.state ?? "delivered"] || a.receivedAt - b.receivedAt,
  );
  return (
    <div className="mt-6">
      <div className="space-y-1 rounded-lg bg-muted/60 px-4 py-3 text-sm leading-6">
        <CodeNote outage={outage} />
        <p>Last reply from the app: {outage.lastReply}.</p>
        <p>{customersPhrase(s.waited, s.customers, s.noEmail, over ? "waited" : "are waiting")}</p>
      </div>
      <ol className="relative mt-6 space-y-4 border-l pl-6 text-[15px]">
        {outage.steps.map((step, i) => (
          <li key={i} className="relative">
            <span className="absolute top-2 -left-[1.72rem] size-2 rounded-full bg-foreground/40" />
            <time className="block font-mono text-xs text-muted-foreground">{hms(step.at)}</time>
            {step.text}
          </li>
        ))}
        <li className="relative">
          <span className={cn("absolute top-2 -left-[1.72rem] size-2 rounded-full", over ? (s.stuck > 0 ? "bg-red-500" : "bg-emerald-500") : "bg-amber-500")} />
          <div className="font-medium">
            The {s.waited} events that {over ? "waited" : "are waiting"}
            {s.stuck > 0 && <span className="text-red-400">, {s.stuck} stuck</span>}
          </div>
          <Rows events={events} appId={outage.appId} />
        </li>
      </ol>
    </div>
  );
}

function Rows({ events, appId, openFirst }: { events: Ev[]; appId?: string; openFirst?: boolean }) {
  const { night } = useNight();
  const [open, setOpen] = useState<string | null>(openFirst ? (events[0]?.id ?? null) : null);
  const [shown, setShown] = useState(30);
  return (
    <div className="mt-3">
      <ul className="divide-y border-y">
        {events.slice(0, shown).map((ev) => {
          const isOpen = open === ev.id;
          return (
            <li key={ev.id}>
              <button
                type="button"
                aria-expanded={isOpen}
                onClick={() => setOpen(isOpen ? null : ev.id)}
                className="grid w-full grid-cols-[1rem_1fr] items-start gap-x-2 py-2 text-left text-sm hover:bg-muted/50 sm:grid-cols-[1rem_5.5rem_1fr_auto]"
              >
                {isOpen ? <ChevronDown className="mt-0.5 size-4" /> : <ChevronRight className="mt-0.5 size-4" />}
                <time className="hidden font-mono text-xs leading-5 text-muted-foreground sm:block">{when(ev.receivedAt, night.now)}</time>
                <span className="min-w-0">
                  <span className="font-medium">{ev.title}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    <span className="sm:hidden">{when(ev.receivedAt, night.now)}, </span>
                    {ev.sender}, {who(ev)}
                  </span>
                </span>
                <StateWord state={worst(ev, appId)} className="col-start-2 text-xs sm:col-start-auto" />
              </button>
              {isOpen && <Unfolded ev={ev} />}
            </li>
          );
        })}
      </ul>
      {events.length > shown && (
        <Button variant="outline" size="sm" className="mt-3" onClick={() => setShown(shown + 100)}>
          Show 100 more of the {events.length - shown} left
        </Button>
      )}
    </div>
  );
}

function Unfolded({ ev }: { ev: Ev }) {
  const { night } = useNight();
  return (
    <div className="mb-3 ml-6 space-y-5 rounded-lg border bg-background p-4">
      <div className="font-mono text-xs break-all text-muted-foreground">
        {ev.type} · event ID {ev.id} · {ev.sender}&apos;s ID {ev.senderId}
        {ev.order && ` · order #${ev.order}`}
      </div>
      {ev.deliveries.map((d) => {
        const app = appOf(night, d.appId);
        return (
          <section key={d.appId}>
            <div className="mb-2 flex flex-wrap items-center gap-2 text-sm">
              <span className="font-semibold">Sent to {app?.name}</span>
              <StateWord state={d.state} className="text-xs" />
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
      <details>
        <summary className="cursor-pointer text-sm font-semibold">What arrived</summary>
        <div className="mt-2 space-y-4">
          <Payload ev={ev} />
          <Headers ev={ev} />
        </div>
      </details>
    </div>
  );
}

function AllEvents() {
  const { night } = useNight();
  const nav = useNav();
  const q = nav.get("q") ?? "";
  const state = nav.get("state") ?? "all";
  const events = filterEvents(night, { q, state });
  return (
    <div>
      <H1>{q ? `Events that mention “${q}”` : "All events"}</H1>
      <div className="mt-4 flex flex-wrap gap-x-5 gap-y-1 text-sm">
        {["all", "stuck", "waiting", "delivered"].map((s) => (
          <Link
            key={s}
            href={nav.href({ state: s === "all" ? null : s }, "all")}
            className={cn(state === s ? "font-semibold underline underline-offset-8" : "text-muted-foreground hover:text-foreground")}
          >
            {s[0]?.toUpperCase() + s.slice(1)} {filterEvents(night, { q, state: s }).length}
          </Link>
        ))}
      </div>
      {events.length === 0 ? (
        <Lead>
          {q ? `No event mentions “${q}”. ` : "No events here. "}
          Search looks at the customer&apos;s email and name, the order number, the event&apos;s name and its ID.
        </Lead>
      ) : (
        <Rows key={`${q}:${state}`} events={events} />
      )}
    </div>
  );
}

function AppDetail({ app }: { app: App }) {
  const { night, act } = useNight();
  const nav = useNav();
  const open = night.outages.find((x) => x.appId === app.id && x.end === undefined);
  const past = night.outages.filter((x) => x.appId === app.id && x.end !== undefined);
  const mine = night.events.filter((e) => deliveryTo(e, app.id));
  const waiting = mine.filter((e) => ["held", "retrying"].includes(deliveryTo(e, app.id)?.state ?? "")).length;
  const stuck = mine.filter((e) => deliveryTo(e, app.id)?.state === "stuck").length;
  const status = appStatus(night, app);
  return (
    <div>
      <H1>{app.name}</H1>
      <p className="mt-1 font-mono text-xs break-all text-muted-foreground">{app.url}</p>
      <Lead>
        <b>{open && status.tone === "failing" ? emailLine(night, open) : `${status.text}.`}</b> {waiting} waiting, {stuck} stuck, {mine.length} arrived in the last 24 hours from{" "}
        {app.senders.join(", ")}.
      </Lead>
      <div className="mt-4 flex flex-wrap gap-3">
        {open && status.tone === "failing" && (
          <Link href={nav.href({ sel: `outage:${open.id}` })} className="self-center underline underline-offset-4">
            See what is happening
          </Link>
        )}
        {past.length > 0 && (
          <Link href={nav.href({ sel: `story:${app.id}` })} className="self-center underline underline-offset-4">
            {past.length} failure{past.length === 1 ? "" : "s"} in the last 24 hours
          </Link>
        )}
        {app.pausedByYouAt === undefined ? (
          <Button variant="outline" onClick={() => act({ type: "pause", appId: app.id })}>
            Pause sending to this app
          </Button>
        ) : (
          <Button onClick={() => act({ type: "resume", appId: app.id })}>Resume and send {waiting}</Button>
        )}
      </div>
      <h2 className="mt-10 mb-3 font-semibold">Settings</h2>
      <AppSettings app={app} />
    </div>
  );
}
