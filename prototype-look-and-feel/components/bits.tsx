"use client";

import { useMemo, useState, type ReactNode } from "react";
import { cn } from "cn";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { appOf, codeLine, headersOf, payloadOf, repos, type App, type DeliveryState, type Ev, type Line, type Outage } from "@/lib/night";
import { hms } from "@/lib/time";
import { useNight } from "./store";

const STATE: Record<DeliveryState, { word: string; dot: string; text: string }> = {
  delivered: { word: "Delivered", dot: "bg-good-dot", text: "text-foreground" },
  retrying: { word: "Sending again", dot: "", text: "text-warn" },
  held: { word: "Waiting", dot: "bg-warn", text: "text-warn" },
  stuck: { word: "Stuck", dot: "bg-trouble", text: "text-trouble font-medium" },
};

export function StateWord({ state, className }: { state: DeliveryState; className?: string }) {
  const s = STATE[state];
  return (
    <span className={cn("inline-flex items-center gap-1.5 whitespace-nowrap", s.text, className)}>
      {state === "retrying" ? <Spinner aria-hidden className="size-3" /> : <span className={cn("size-2 shrink-0 rounded-full", s.dot)} />}
      {s.word}
    </span>
  );
}

export const who = (ev: Ev) => ev.customer?.email ?? ev.git?.repo ?? "no email in this event";

export function History({ lines }: { lines: Line[] }) {
  return (
    <ol className="space-y-1.5">
      {lines.map((l, i) => (
        <li key={i} className="grid grid-cols-[4.25rem_1fr] gap-x-3 text-sm">
          <time className="pt-0.5 font-mono text-xs text-muted-foreground">{hms(l.at)}</time>
          {l.ok === undefined ? (
            <span className="text-muted-foreground">{l.label}</span>
          ) : (
            <div className="min-w-0">
              <span>{l.label}</span>
              <span className={l.ok ? "text-good" : "text-trouble"}>
                {l.ok ? ": " : ": failed, "}
                {l.reply}
              </span>
              {l.ms !== undefined && l.ms < 10_000 && <span className="text-muted-foreground"> in {l.ms} ms</span>}
              {l.body && (
                <Collapsible>
                  <CollapsibleTrigger render={<Button variant="link" size="xs" className="px-0 text-muted-foreground" />}>What the app sent back</CollapsibleTrigger>
                  <CollapsibleContent>
                    <pre className="mt-1 overflow-x-auto rounded-md bg-muted p-2 font-mono text-xs leading-5">{l.body}</pre>
                  </CollapsibleContent>
                </Collapsible>
              )}
            </div>
          )}
        </li>
      ))}
    </ol>
  );
}

export function Payload({ ev }: { ev: Ev }) {
  const text = useMemo(() => JSON.stringify(payloadOf(ev), null, 2), [ev]);
  const lines = text.split("\n");
  const [all, setAll] = useState(false);
  const [wrap, setWrap] = useState(true);
  const [copied, setCopied] = useState(false);
  const short = lines.length <= 24;
  return (
    <div>
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          {lines.length} lines, {(text.length / 1024).toFixed(1)} KB
        </span>
        <span className="flex gap-3">
          <Button variant="link" size="xs" className="px-0 text-muted-foreground" onClick={() => setWrap(!wrap)}>
            {wrap ? "Don't wrap long lines" : "Wrap long lines"}
          </Button>
          <Button
            variant="link"
            size="xs"
            className="px-0 text-muted-foreground"
            onClick={() => {
              void navigator.clipboard.writeText(text); // a failed copy needs no handling in a prototype
              setCopied(true);
            }}
          >
            {copied ? "Copied" : "Copy"}
          </Button>
        </span>
      </div>
      <pre
        className={cn(
          "max-h-[28rem] overflow-auto rounded-md bg-muted p-3 font-mono text-xs leading-5",
          wrap && "break-all whitespace-pre-wrap",
        )}
      >
        {short || all ? text : lines.slice(0, 24).join("\n")}
      </pre>
      {!short && (
        <Button variant="link" size="xs" className="mt-1 px-0 text-muted-foreground" onClick={() => setAll(!all)}>
          {all ? "Show the first 24 lines only" : `Show all ${lines.length} lines`}
        </Button>
      )}
    </div>
  );
}

export function Headers({ ev }: { ev: Ev }) {
  return (
    <dl className="grid grid-cols-1 gap-x-4 gap-y-1 font-mono text-xs sm:grid-cols-[14rem_1fr]">
      {headersOf(ev).map(([name, value]) => (
        <div key={name} className="contents">
          <dt className="text-muted-foreground">{name}</dt>
          <dd className="mb-1 break-all sm:mb-0">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

type ButtonLook = { variant?: "default" | "outline" | "secondary" | "ghost"; size?: "default" | "sm" | "xs" | "lg"; className?: string };

export function Resend({ ids, appId, children, variant = "default", size = "default", className }: { ids: string[]; appId: string; children: ReactNode } & ButtonLook) {
  const { night, resendNow } = useNight();
  const [open, setOpen] = useState(false);
  const app = appOf(night, appId);
  const many = ids.length > 1;
  const count = `${ids.length} event${many ? "s" : ""}`;
  return (
    <>
      <Button variant={variant} size={size} className={className} disabled={ids.length === 0} onClick={() => (many ? setOpen(true) : resendNow(ids, appId))}>
        {children}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Re-send {count} to {app?.name}?
            </DialogTitle>
            <DialogDescription>
              Each one goes back into normal sending with a fresh 5 tries. It keeps the same event ID, so the app can skip any it has already handled.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={() => {
                resendNow(ids, appId);
                setOpen(false);
              }}
            >
              Re-send {count}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function TryNow({ appId, variant = "default" }: { appId: string; variant?: ButtonLook["variant"] }) {
  const { act } = useNight();
  const [trying, setTrying] = useState(false);
  return (
    <Button
      variant={variant}
      disabled={trying}
      onClick={() => {
        setTrying(true);
        setTimeout(() => {
          act({ type: "tryNow", appId });
          setTrying(false);
        }, 1200);
      }}
    >
      {trying && <Spinner aria-hidden />}
      {trying ? "Trying" : "Try now"}
    </Button>
  );
}

export function CodeNote({ outage, className, short }: { outage: Outage; className?: string; short?: boolean }) {
  const { night, act } = useNight();
  const line = codeLine(night, outage);
  if (line.kind === "unlinked") {
    return (
      <div className={cn("flex flex-wrap items-center gap-2 text-sm", className)}>
        <span>Link this app to its code to see what shipped before this</span>
        <Select<string> onValueChange={(repo) => repo && act({ type: "link", appId: outage.appId, repo })}>
          <SelectTrigger aria-label="Repository for this app">
            <SelectValue placeholder="Choose a repository" />
          </SelectTrigger>
          <SelectContent>
            {repos(night).map((r) => (
              <SelectItem key={r} value={r}>
                {r}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    );
  }
  if (line.kind === "none") return <p className={className}>No code merged in the 24 hours before this.</p>;
  return (
    <div className={className}>
      <p className={line.kind === "related" ? "font-medium" : undefined}>{line.text}</p>
      {!short && line.earlier.map((text) => (
        <p key={text} className="text-muted-foreground">
          Earlier: {text}
        </p>
      ))}
    </div>
  );
}

const WAITS = [1, 5, 15, 30, 60];

export function AppSettings({ app }: { app: App }) {
  const { night, act } = useNight();
  return (
    <div className="space-y-4 text-sm">
      <div>
        <div className="mb-1.5">Message me after the app has been failing for</div>
        <div className="inline-flex gap-0.5 rounded-lg border p-0.5">
          {WAITS.map((m) => (
            <Button
              key={m}
              size="sm"
              variant={app.waitMinutes === m ? "default" : "ghost"}
              aria-pressed={app.waitMinutes === m}
              onClick={() => act({ type: "wait", appId: app.id, minutes: m })}
              className="tabular-nums"
            >
              {m}
            </Button>
          ))}
          <span className="self-center px-2 text-muted-foreground">minutes</span>
        </div>
      </div>
      <div>
        <div className="mb-1.5">Code for this app lives in</div>
        <Select<string> value={app.repo ?? null} onValueChange={(repo) => repo && act({ type: "link", appId: app.id, repo })}>
          <SelectTrigger aria-label="Repository for this app" className="max-w-full">
            <SelectValue placeholder="Not linked" />
          </SelectTrigger>
          <SelectContent>
            {repos(night).map((r) => (
              <SelectItem key={r} value={r}>
                {r}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  );
}

export function FirstScreen() {
  return (
    <div className="mx-auto max-w-xl px-5 py-20">
      <h1 className="text-3xl font-semibold tracking-tight">Nothing is set up yet.</h1>
      <p className="mt-3 text-muted-foreground">
        Catchup sits between the services that send you events and your own apps. It saves every event, sends it on, and tries again by itself when an app is down.
      </p>
      <div className="mt-10 space-y-6">
        <div className="grid gap-2 sm:grid-cols-[11rem_1fr] sm:items-center sm:gap-5">
          <Button size="lg">Set up a test</Button>
          <p className="text-sm text-muted-foreground">Adds Stripe, Shopify and GitHub as senders, and two test apps that receive their events.</p>
        </div>
        <div className="grid gap-2 sm:grid-cols-[11rem_1fr] sm:items-center sm:gap-5">
          <Button size="lg" variant="outline">
            Add your own app
          </Button>
          <p className="text-sm text-muted-foreground">For a server you already run.</p>
        </div>
      </div>
    </div>
  );
}
