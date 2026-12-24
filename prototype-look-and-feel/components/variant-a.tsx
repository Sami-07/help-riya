"use client";

// Variant A, "The briefing": one sentence answers "does anything need me?", then the night is told
// as a short written report. Every deeper look is its own page.
import { useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { cn } from "cn";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  appOf, appStatus, customersPhrase, deliveryTo, emailLine, filterEvents, lastEventFrom, outageStats, overview, sendersPhrase, storyStats, worst,
  SENDERS, type App, type Ev, type Outage,
} from "@/lib/night";
import { ago, date, hm, hms, span, when } from "@/lib/time";
import { AppSettings, CodeNote, FirstScreen, Headers, History, Payload, Resend, StateWord, who } from "./bits";
import { useNav, useNight } from "./store";

export function VariantA() {
  const { night } = useNight();
  const nav = useNav();
  const view = nav.get("view") ?? "home";
  return (
    <div className="min-h-screen">
      <header className="border-b">
        <div className="mx-auto flex max-w-3xl flex-wrap items-center gap-x-5 gap-y-2 px-5 py-3 text-sm">
          <Link href={nav.href({})} className="text-base font-semibold tracking-tight">
            Catchup
          </Link>
          <nav className="flex gap-4 text-muted-foreground">
            <Link href={nav.href({})} className={cn("hover:text-foreground", view === "home" && "text-foreground")}>
              Home
            </Link>
            <Link href={nav.href({ view: "events" })} className={cn("hover:text-foreground", view === "events" && "text-foreground")}>
              Events
            </Link>
            <span className="opacity-40" title="Not in this round of the prototype">
              Test
            </span>
            <span className="opacity-40" title="Not in this round of the prototype">
              Messages
            </span>
          </nav>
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
      </header>
      {night.apps.length === 0 ? (
        <FirstScreen />
      ) : (
        <main className="mx-auto max-w-3xl px-5 py-10">
          {view === "outage" ? <OutagePage /> : view === "app" ? <AppPage /> : view === "events" ? <EventsPage /> : view === "event" ? <EventPage /> : <Home />}
        </main>
      )}
    </div>
  );
}

const TONE = { needs: "border-trouble text-trouble", now: "border-warn text-warn", handled: "border-good-dot text-good", quiet: "border-border text-muted-foreground" };

function Block({ tone, kicker, children }: { tone: keyof typeof TONE; kicker: string; children: ReactNode }) {
  return (
    <section
      className={cn(
        "border-l-2 pl-5 refined:border-l-0",
        TONE[tone].split(" ")[0],
        tone === "needs" || tone === "now" ? "refined:-mx-3 refined:rounded-xl refined:p-3 refined:sm:-mx-5 refined:sm:p-5" : "refined:border-t refined:border-border refined:pt-8 refined:pl-0",
        tone === "needs" && "refined:bg-trouble/8",
        tone === "now" && "refined:bg-warn/8",
      )}
    >
      <div className={cn("mb-2 text-xs font-semibold tracking-wider uppercase refined:text-sm refined:font-medium refined:tracking-normal refined:normal-case", TONE[tone].split(" ")[1])}>{kicker}</div>
      <div className="space-y-2 text-[15px] leading-7 text-foreground">{children}</div>
    </section>
  );
}

function Back({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link href={href} className="mb-6 inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
      <ArrowLeft className="size-4" />
      {children}
    </Link>
  );
}

export type BriefingLinks = { outage: (id: string) => string; event: (id: string) => string; stuck: string };

export function Briefing({ links, children }: { links: BriefingLinks; children?: ReactNode }) {
  const { night, act } = useNight();
  const o = overview(night);
  const stuckCount = o.stuckByApp.reduce((n, g) => n + g.events.length, 0);
  const firstFailing = o.failing[0];
  const failingApp = firstFailing ? appOf(night, firstFailing.appId) : undefined;
  const headline =
    o.needs === 0
      ? failingApp
        ? `${failingApp.name} is failing. You don't need to do anything yet.`
        : "Nothing needs you."
      : o.paused.length === 0
        ? `${stuckCount} event${stuckCount === 1 ? " needs" : "s need"} you.`
        : `${o.needs} things need you.`;
  const handledCount = o.handled.reduce((n, g) => n + g.outages.length, 0);

  return (
    <div>
      <p className="text-sm text-muted-foreground">
        {date(night.now)}, {hm(night.now)}
      </p>
      <h1 className="mt-2 text-4xl leading-[1.1] font-semibold tracking-tight text-balance sm:text-5xl">{headline}</h1>
      <p className="mt-4 text-lg text-muted-foreground">
        {handledCount === 0 && o.failing.length === 0 && o.needs === 0
          ? `All ${night.events.length} events from the last 24 hours were delivered. No app failed.`
          : handledCount > 0
            ? `${handledCount === 1 ? "One failure" : `${handledCount} failures`} in the last 24 hours ${handledCount === 1 ? "was" : "were"} handled without you.`
            : "Nothing else happened in the last 24 hours."}
      </p>

      <div className="mt-10 space-y-10">
        {o.stuckByApp.map(({ app, events }) => {
          const last = events[0] ? deliveryTo(events[0], app.id)?.lines.findLast((l) => l.ok === false) : undefined;
          const told = night.messages.find((m) => m.subject.includes("stuck"));
          return (
            <Block key={app.id} tone="needs" kicker="Needs you">
              <p className="text-xl font-semibold">
                {events.length} event{events.length === 1 ? " is" : "s are"} stuck on the way to {app.name}.
              </p>
              <p>
                {events.length === 1 ? "It" : "Each"} failed 5 times while the rest of the app was working, so we stopped trying.
                {last && ` Last reply from the app: ${last.reply}.`}
              </p>
              <ul className="text-sm">
                {events.slice(0, 5).map((ev) => (
                  <li key={ev.id}>
                    <Link href={links.event(ev.id)} className="underline underline-offset-2">
                      {ev.title}
                    </Link>
                    <span className="text-muted-foreground">
                      {" "}
                      arrived {when(ev.receivedAt, night.now)}, {who(ev)}
                    </span>
                  </li>
                ))}
              </ul>
              <div className="flex flex-wrap items-center gap-3 pt-2">
                <Resend ids={events.map((e) => e.id)} appId={app.id} size="lg">
                  Re-send {events.length === 1 ? "it" : `all ${events.length}`}
                </Resend>
                <Link href={links.stuck} className={buttonVariants({ variant: "outline", size: "lg" })}>
                  Look at them first
                </Link>
                {told && <span className="text-sm text-muted-foreground">We emailed you about this at {hm(told.at)}.</span>}
              </div>
            </Block>
          );
        })}

        {o.paused.map(({ app, waiting }) => (
          <Block key={app.id} tone="needs" kicker="Needs you">
            <p className="text-xl font-semibold">
              You paused {app.name} at {when(app.pausedByYouAt ?? night.now, night.now)} and it is still paused.
            </p>
            <p>
              {waiting} event{waiting === 1 ? " is" : "s are"} waiting. We send it nothing, not even a test, until you press Resume.
            </p>
            <div className="pt-2">
              <Button size="lg" onClick={() => act({ type: "resume", appId: app.id })}>
                Resume and send {waiting === 1 ? "it" : `all ${waiting}`}
              </Button>
            </div>
          </Block>
        ))}

        {o.failing.map((outage) => {
          const app = appOf(night, outage.appId);
          const s = outageStats(night, outage);
          return (
            <Block key={outage.id} tone="now" kicker="Happening now">
              <p className="text-xl font-semibold">{emailLine(night, outage)}</p>
              <p>
                {s.waited} event{s.waited === 1 ? " is" : "s are"} waiting: {sendersPhrase(s.bySender)}. Nothing is lost. When the app answers, we send everything that is waiting, oldest first.
              </p>
              <p>Last reply from the app: {outage.lastReply}.</p>
              <CodeNote outage={outage} />
              <div className="flex flex-wrap gap-3 pt-2">
                <Button size="lg" variant="outline" onClick={() => act({ type: "tryNow", appId: outage.appId })}>
                  Try now
                </Button>
                <Link href={links.outage(outage.id)} className={buttonVariants({ variant: "outline", size: "lg" })}>
                  See what is happening
                </Link>
              </div>
              {outage.steps.at(-1)?.text.startsWith("You pressed") && <p className="text-sm text-muted-foreground">{outage.steps.at(-1)?.text}</p>}
              <p className="sr-only">{app?.name}</p>
            </Block>
          );
        })}

        {o.handled.map(({ app, outages }) => (
          <Handled key={app.id} app={app} outages={outages} links={links} />
        ))}

        {children}
      </div>
    </div>
  );
}

function Home() {
  const { night } = useNight();
  const nav = useNav();
  const undelivered = night.events.filter((e) => worst(e) !== "delivered").length;
  return (
    <Briefing
      links={{
        outage: (id) => nav.href({ view: "outage", id }),
        event: (id) => nav.href({ view: "event", id }),
        stuck: nav.href({ view: "events", state: "stuck" }),
      }}
    >
        <Block tone="quiet" kicker="The last 24 hours">
          <p>
            {night.events.length} events arrived.{" "}
            {undelivered === 0 ? "Every one was delivered to every app it goes to." : `${undelivered} ${undelivered === 1 ? "is" : "are"} not delivered yet.`}{" "}
            <Link href={nav.href({ view: "events" })} className="underline underline-offset-2">
              See all events
            </Link>
          </p>
          <ul className="divide-y text-sm">
            {night.apps.map((app) => {
              const status = appStatus(night, app);
              return (
                <li key={app.id}>
                  <Link href={nav.href({ view: "app", id: app.id })} className="grid gap-x-4 py-2 hover:bg-muted/50 sm:grid-cols-[14rem_1fr]">
                    <span className="font-medium">{app.name}</span>
                    <span className={status.tone === "ok" ? "text-muted-foreground" : status.tone === "failing" ? "text-warn" : "text-trouble"}>{status.text}</span>
                  </Link>
                </li>
              );
            })}
            {SENDERS.map((sender) => {
              const last = lastEventFrom(night, sender);
              return (
                <li key={sender} className="grid gap-x-4 py-2 sm:grid-cols-[14rem_1fr]">
                  <span className="font-medium">{sender}</span>
                  <span className="text-muted-foreground">{last ? `Last event received ${ago(last, night.now)}` : "No event in the last 24 hours"}</span>
                </li>
              );
            })}
          </ul>
        </Block>
    </Briefing>
  );
}

function Handled({ app, outages, links }: { app: App; outages: Outage[]; links: BriefingLinks }) {
  const { night } = useNight();
  const s = storyStats(night, outages);
  const [only] = outages;
  if (outages.length === 1 && only) {
    const one = outageStats(night, only);
    return (
      <Block tone="handled" kicker="Handled without you">
        <p className="text-xl font-semibold">
          {app.name} failed every delivery for {span((only.end ?? night.now) - only.start)}, from {when(only.start, night.now)} to {hm(only.end ?? night.now)}.
        </p>
        <p>
          {one.waited} events waited: {sendersPhrase(one.bySender)}.{" "}
          {one.stuck === 0 && one.held + one.retrying === 0
            ? `All ${one.waited} were delivered once the app answered again.`
            : `${one.delivered} of ${one.waited} were delivered once the app answered again.`}{" "}
          {customersPhrase(one.waited, one.customers, one.noEmail).split(". ").slice(1).join(". ")}
        </p>
        <CodeNote outage={only} short />
        <p className="text-muted-foreground">
          Last reply from the app: {only.lastReply}. {emailLine(night, only)}
        </p>
        <Link href={links.outage(only.id)} className="inline-block font-medium underline underline-offset-4">
          See what happened, minute by minute
        </Link>
      </Block>
    );
  }
  return (
    <Block tone="handled" kicker="Handled without you">
      <p className="text-xl font-semibold">
        {app.name} failed {outages.length} times in the last 24 hours, for {span(s.downFor)} in total.
      </p>
      <p>
        {s.waited} events waited. {s.stuck + s.held === 0 ? "Every one was delivered" : `${s.delivered} were delivered`} once the app answered again. They belong to {s.customers} customers. No email
        was sent, because no failure lasted your {app.waitMinutes} minutes.
      </p>
      <ul className="text-sm">
        {outages.map((outage) => (
          <li key={outage.id}>
            <Link href={links.outage(outage.id)} className="grid grid-cols-[1fr_auto] gap-x-3 py-1 hover:bg-muted/50 sm:grid-cols-[12.5rem_6rem_1fr]">
              <span className="font-mono text-xs leading-6">
                {when(outage.start, night.now)} to {hm(outage.end ?? night.now)}
              </span>
              <span className="hidden text-muted-foreground sm:block">{span((outage.end ?? night.now) - outage.start)}</span>
              <span className="underline underline-offset-2">{outageStats(night, outage).waited} events waited</span>
            </Link>
          </li>
        ))}
      </ul>
    </Block>
  );
}

function Answer({ label, value, tone }: { label: string; value: string; tone?: "bad" | "wait" }) {
  return (
    <div className="border-t pt-3">
      <div className="text-xs tracking-wide text-muted-foreground uppercase">{label}</div>
      <div className={cn("mt-1 text-2xl font-semibold tracking-tight", tone === "bad" && "text-trouble", tone === "wait" && "text-warn")}>{value}</div>
    </div>
  );
}

function OutagePage() {
  const { night, act } = useNight();
  const nav = useNav();
  const outage = night.outages.find((x) => x.id === nav.get("id"));
  const app = outage ? appOf(night, outage.appId) : undefined;
  if (!outage || !app) return <p>That failure is not in this login.</p>;
  const s = outageStats(night, outage);
  const over = outage.end !== undefined;
  const stuckIds = s.events.filter((e) => deliveryTo(e, app.id)?.state === "stuck").map((e) => e.id);
  return (
    <div>
      <Back href={nav.href({})}>Home</Back>
      <h1 className="text-3xl leading-tight font-semibold tracking-tight text-balance">
        {over
          ? `${app.name} failed every delivery for ${span((outage.end ?? night.now) - outage.start)}`
          : `${app.name} has failed every delivery since ${when(outage.start, night.now)}`}
      </h1>
      <p className="mt-2 text-muted-foreground">
        {over ? `${when(outage.start, night.now)} to ${hm(outage.end ?? night.now)}. ` : ""}
        {emailLine(night, outage)}
      </p>

      <div className="mt-8 grid gap-5 sm:grid-cols-3">
        <Answer label="Recovered by itself" value={`${s.delivered} of ${s.waited}`} />
        <Answer label={over ? "Stuck, needs you" : "Waiting"} value={String(over ? s.stuck : s.held + s.retrying)} tone={over ? (s.stuck > 0 ? "bad" : undefined) : "wait"} />
        <Answer label="Is it over?" value={over ? `Yes, since ${hm(outage.end ?? night.now)}` : "No"} tone={over ? undefined : "wait"} />
      </div>

      <div className="mt-8 space-y-2 text-[15px] leading-7">
        <p>{customersPhrase(s.waited, s.customers, s.noEmail, over ? "waited" : "are waiting")}</p>
        <CodeNote outage={outage} />
        <p>Last reply from the app: {outage.lastReply}.</p>
      </div>

      <div className="mt-6 flex flex-wrap gap-3">
        {stuckIds.length > 0 && (
          <Resend ids={stuckIds} appId={app.id} size="lg">
            Re-send the {stuckIds.length} stuck event{stuckIds.length === 1 ? "" : "s"}
          </Resend>
        )}
        {!over && (
          <Button size="lg" variant="outline" onClick={() => act({ type: "tryNow", appId: app.id })}>
            Try now
          </Button>
        )}
        <Link href={nav.href({ view: "app", id: app.id })} className={buttonVariants({ variant: "outline", size: "lg" })}>
          Open {app.name}
        </Link>
      </div>

      <h2 className="mt-12 mb-3 text-lg font-semibold">What happened</h2>
      <ol className="space-y-2 border-l pl-5 text-[15px]">
        {outage.steps.map((step, i) => (
          <li key={i} className="grid gap-x-4 sm:grid-cols-[4.5rem_1fr]">
            <time className="font-mono text-xs leading-6 text-muted-foreground">{hms(step.at)}</time>
            <span>{step.text}</span>
          </li>
        ))}
      </ol>

      <h2 className="mt-12 mb-1 text-lg font-semibold">
        The {s.waited} events that {over ? "waited" : "are waiting"}
      </h2>
      <EventList events={s.events} appId={app.id} />
    </div>
  );
}

function EventList({ events, appId }: { events: Ev[]; appId?: string }) {
  const { night } = useNight();
  const nav = useNav();
  const [shown, setShown] = useState(50);
  return (
    <div>
      <ul className="divide-y">
        {events.slice(0, shown).map((ev) => {
          const state = worst(ev, appId);
          const bad = ev.deliveries.filter((d) => d.state !== "delivered" && (!appId || d.appId === appId));
          return (
            <li key={ev.id}>
              <Link href={nav.href({ view: "event", id: ev.id })} className="grid gap-x-4 py-2.5 text-sm hover:bg-muted/50 sm:grid-cols-[5.5rem_1fr_auto]">
                <time className="font-mono text-xs leading-5 text-muted-foreground">{when(ev.receivedAt, night.now)}</time>
                <span className="min-w-0">
                  <span className="font-medium">{ev.title}</span>
                  <span className="block truncate text-muted-foreground">
                    {ev.sender}, {who(ev)}
                  </span>
                </span>
                <span className="sm:text-right">
                  <StateWord state={state} />
                  {!appId && (
                    <span className="block text-xs text-muted-foreground">
                      {bad.length === 0 ? `to ${ev.deliveries.length} app${ev.deliveries.length === 1 ? "" : "s"}` : `for ${bad.map((d) => appOf(night, d.appId)?.name).join(", ")}`}
                    </span>
                  )}
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
      {events.length > shown && (
        <Button variant="outline" className="mt-4" onClick={() => setShown(shown + 100)}>
          Show 100 more of the {events.length - shown} left
        </Button>
      )}
    </div>
  );
}

const FILTERS = [
  { key: "all", name: "All" },
  { key: "stuck", name: "Stuck" },
  { key: "waiting", name: "Waiting" },
  { key: "delivered", name: "Delivered" },
];

function EventsPage() {
  const { night } = useNight();
  const nav = useNav();
  const q = nav.get("q") ?? "";
  const state = nav.get("state") ?? "all";
  const events = filterEvents(night, { q, state });
  const stuckApps = [...new Set(events.flatMap((e) => e.deliveries.filter((d) => d.state === "stuck").map((d) => d.appId)))];
  const [oneApp] = stuckApps;
  return (
    <div>
      <h1 className="text-3xl font-semibold tracking-tight">{q ? `Events that mention “${q}”` : "Events"}</h1>
      <p className="mt-2 text-muted-foreground">
        {events.length} {q || state !== "all" ? "found" : "arrived"} in the last 24 hours.
      </p>
      <div className="mt-6 flex flex-wrap items-center gap-x-5 gap-y-2 border-b pb-3 text-sm">
        {FILTERS.map((f) => (
          <Link
            key={f.key}
            href={nav.href({ state: f.key === "all" ? null : f.key }, "all")}
            className={cn("hover:text-foreground", state === f.key ? "font-semibold text-foreground underline underline-offset-8" : "text-muted-foreground")}
          >
            {f.name} {f.key !== "all" && filterEvents(night, { q, state: f.key }).length}
          </Link>
        ))}
        {state === "stuck" && stuckApps.length === 1 && oneApp && (
          <span className="ml-auto">
            <Resend ids={events.map((e) => e.id)} appId={oneApp} size="sm">
              Re-send these {events.length}
            </Resend>
          </span>
        )}
      </div>
      {events.length === 0 ? (
        <p className="mt-10 text-[15px] leading-7">
          {q ? `No event mentions “${q}”. ` : "No events here. "}
          {q && "Search looks at the customer's email and name, the order number, the event's name and its ID. It covers the events we have received, so an event that never reached us cannot be found here."}
        </p>
      ) : (
        <EventList events={events} />
      )}
    </div>
  );
}

function EventPage() {
  const { night } = useNight();
  const nav = useNav();
  const ev = night.events.find((e) => e.id === nav.get("id"));
  if (!ev) return <p>That event is not in this login.</p>;
  return (
    <div>
      <Back href={ev.outageId ? nav.href({ view: "outage", id: ev.outageId }) : nav.href({ view: "events" })}>{ev.outageId ? "The failure this event waited in" : "Events"}</Back>
      <p className="text-sm text-muted-foreground">
        {ev.sender} sent <span className="font-mono">{ev.type}</span>
      </p>
      <h1 className="mt-1 text-3xl leading-tight font-semibold tracking-tight">{ev.title}</h1>
      <dl className="mt-5 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-[9rem_1fr]">
        <dt className="text-muted-foreground">Arrived</dt>
        <dd>
          {date(ev.receivedAt)}, {hms(ev.receivedAt)}
        </dd>
        <dt className="text-muted-foreground">{ev.git ? "Repository" : "Customer"}</dt>
        <dd className="break-all">{ev.customer ? `${ev.customer.name}, ${ev.customer.email}` : who(ev)}</dd>
        {ev.order && (
          <>
            <dt className="text-muted-foreground">Order</dt>
            <dd>#{ev.order}</dd>
          </>
        )}
        <dt className="text-muted-foreground">Event ID</dt>
        <dd className="font-mono text-xs leading-5">{ev.id} (same on every try, so an app can skip repeats)</dd>
        <dt className="text-muted-foreground">{ev.sender}&apos;s own ID</dt>
        <dd className="font-mono text-xs leading-5 break-all">{ev.senderId}</dd>
      </dl>

      <h2 className="mt-12 text-lg font-semibold">Where it went, and what came back each time</h2>
      <div className="mt-3 space-y-8">
        {ev.deliveries.map((d) => {
          const app = appOf(night, d.appId);
          return (
            <section key={d.appId} className="border-t pt-4">
              <div className="mb-3 flex flex-wrap items-center gap-3">
                <h3 className="font-semibold">{app?.name}</h3>
                <StateWord state={d.state} className="text-sm" />
                <span className="ml-auto">
                  <Resend ids={[ev.id]} appId={d.appId} variant={d.state === "stuck" ? "default" : "outline"} size="sm">
                    Re-send to {app?.name}
                  </Resend>
                </span>
              </div>
              <History lines={d.lines} />
            </section>
          );
        })}
      </div>

      <h2 className="mt-12 mb-3 text-lg font-semibold">What arrived</h2>
      <Payload ev={ev} />
      <details className="mt-4">
        <summary className="cursor-pointer text-sm font-medium">Headers</summary>
        <div className="mt-3">
          <Headers ev={ev} />
        </div>
      </details>
    </div>
  );
}

function AppPage() {
  const { night, act } = useNight();
  const nav = useNav();
  const app = appOf(night, nav.get("id") ?? "");
  if (!app) return <p>That app is not in this login.</p>;
  const open = night.outages.find((o) => o.appId === app.id && o.end === undefined);
  const past = night.outages.filter((o) => o.appId === app.id && o.end !== undefined);
  const mine = night.events.filter((e) => deliveryTo(e, app.id));
  const waiting = mine.filter((e) => ["held", "retrying"].includes(deliveryTo(e, app.id)?.state ?? ""));
  const stuck = mine.filter((e) => deliveryTo(e, app.id)?.state === "stuck");
  const status = appStatus(night, app);
  return (
    <div>
      <Back href={nav.href({})}>Home</Back>
      <h1 className="text-3xl font-semibold tracking-tight">{app.name}</h1>
      <p className="mt-1 font-mono text-xs break-all text-muted-foreground">{app.url}</p>

      <p className={cn("mt-6 text-xl leading-snug font-semibold", status.tone === "failing" && "text-warn", status.tone === "paused" && "text-trouble")}>
        {open && status.tone === "failing" ? emailLine(night, open) : `${status.text}.`}
      </p>
      <p className="mt-2 text-[15px] leading-7">
        {waiting.length} event{waiting.length === 1 ? " is" : "s are"} waiting and {stuck.length} {stuck.length === 1 ? "is" : "are"} stuck.
        {open && ` Last reply from the app: ${open.lastReply}.`}
      </p>
      {open && <CodeNote outage={open} className="mt-2 text-[15px] leading-7" />}
      <div className="mt-5 flex flex-wrap gap-3">
        {open && status.tone === "failing" && (
          <Button size="lg" onClick={() => act({ type: "tryNow", appId: app.id })}>
            Try now
          </Button>
        )}
        {stuck.length > 0 && (
          <Resend ids={stuck.map((e) => e.id)} appId={app.id} size="lg">
            Re-send the {stuck.length} stuck
          </Resend>
        )}
        {app.pausedByYouAt === undefined ? (
          <Button size="lg" variant="outline" onClick={() => act({ type: "pause", appId: app.id })}>
            Pause sending to this app
          </Button>
        ) : (
          <Button size="lg" onClick={() => act({ type: "resume", appId: app.id })}>
            Resume and send {waiting.length}
          </Button>
        )}
      </div>

      <h2 className="mt-12 mb-2 text-lg font-semibold">What sends to it</h2>
      <ul className="divide-y text-sm">
        {app.senders.map((sender) => {
          const pausedByUs = open && night.events.some((e) => e.outageId === open.id && e.sender === sender);
          return (
            <li key={sender} className="grid gap-x-4 py-2 sm:grid-cols-[12rem_1fr_auto]">
              <span className="font-medium">
                {sender} → {app.name}
              </span>
              <span className={app.pausedByYouAt !== undefined ? "text-trouble" : pausedByUs ? "text-warn" : "text-muted-foreground"}>
                {app.pausedByYouAt !== undefined ? "Paused by you. No tests are sent." : pausedByUs ? "Paused by us. One waiting event is sent as a test every minute." : "Sending"}
              </span>
              <span className="text-muted-foreground">{mine.filter((e) => e.sender === sender).length} events in 24 hours</span>
            </li>
          );
        })}
      </ul>

      {past.length > 0 && (
        <>
          <h2 className="mt-12 mb-2 text-lg font-semibold">Failures in the last 24 hours</h2>
          <ul className="divide-y text-sm">
            {past.map((o) => (
              <li key={o.id}>
                <Link href={nav.href({ view: "outage", id: o.id })} className="grid gap-x-4 py-2 hover:bg-muted/50 sm:grid-cols-[12rem_1fr]">
                  <span className="font-mono text-xs leading-5">
                    {when(o.start, night.now)} to {hm(o.end ?? night.now)}
                  </span>
                  <span>
                    {span((o.end ?? night.now) - o.start)}, {outageStats(night, o).waited} events waited
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}

      <h2 className="mt-12 mb-3 text-lg font-semibold">Settings</h2>
      <AppSettings app={app} />
    </div>
  );
}
