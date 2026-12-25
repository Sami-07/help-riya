"use client";

import type { SampleEvent, SenderKind } from "database/client";
import { rules } from "database/rules";
import type { findAppsReached, findTestBatch } from "database/test-batch";
import { cn } from "cn";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { count } from "@/lib/count";
import { eventsHref } from "@/lib/events-address";
import { when } from "@/lib/when";
import { LinkSpinner } from "./link-spinner";
import { WorkingButton } from "./working-button";

type App = Awaited<ReturnType<typeof findAppsReached>>[number];
type Sender = { id: string; kind: SenderKind; name: string; apps: App[] };
type Sample = { sample: SampleEvent; kind: SenderKind; name: string };
type Batch = NonNullable<Awaited<ReturnType<typeof findTestBatch>>>;

const HOW_MANY = [1, 10, 100] as const;
const APPS_CHANGED = 409;

const list = new Intl.ListFormat("en-GB");

/** Filled in so that one press sends one event of the first sender. */
export function SendSamples({
  senders,
  samples,
  last,
  timeZone,
}: {
  senders: [Sender, ...Sender[]];
  samples: Sample[];
  last: Batch | null;
  timeZone: string;
}) {
  const [senderId, setSenderId] = useState(senders[0].id);
  const [sample, setSample] = useState<SampleEvent>();
  const [howMany, setHowMany] = useState<(typeof HOW_MANY)[number]>(1);
  const [asking, setAsking] = useState<"first" | "again">();
  // Not a transition: React would hold back what the page reads meanwhile until the send is over.
  const [press, setPress] = useState<{
    batchId: string;
    before: string | undefined;
    isOver: boolean;
    problem?: string;
  }>();
  const [isReading, startReading] = useTransition();
  const router = useRouter();

  const sender = senders.find(({ id }) => id === senderId) ?? senders[0];
  const offered = samples.filter(({ kind }) => kind === sender.kind);
  const chosen = offered.find((one) => one.sample === sample) ?? offered[0];
  const ownApps = sender.apps.filter(({ kind }) => kind === "own_url");
  const isSending = press?.isOver === false;
  const isUnderWay = last?.unfinished?.isStopped === false;
  // `last` can still be the send before the press, or one from another tab.
  const isOfPress = last?.id === press?.batchId;
  const problem = isOfPress ? undefined : press?.problem;
  const isLastShown =
    !press || isOfPress || (press.isOver && last?.id !== press.before);
  const isQuestionOpen = asking !== undefined && ownApps.length > 0;

  const send = async () => {
    if (!chosen) return;
    const started = { batchId: crypto.randomUUID(), before: last?.id };
    setAsking(undefined);
    setPress({ ...started, isOver: false });
    let status: number | undefined;
    try {
      const reply = await fetch("/test/send", {
        method: "POST",
        // Someone who is signed out is led to the sign-in, which shows as status 0.
        redirect: "manual",
        body: JSON.stringify({
          batchId: started.batchId,
          senderId: sender.id,
          sample: chosen.sample,
          count: howMany,
          appIds: sender.apps.map(({ id }) => id),
        }),
      });
      status = reply.status;
    } catch (error) {
      console.error("A send got no answer:", error);
    }
    const problem = findProblem(status, sender.name);
    setPress({ ...started, isOver: true, problem });
    startReading(() => {
      router.refresh();
      if (status === APPS_CHANGED) setAsking("again");
    });
  };

  const warning = problem && (
    <p role="alert" className="text-sm text-trouble">
      {problem}
    </p>
  );
  return (
    <div className="space-y-6">
      <div className="grid gap-6 sm:grid-cols-2 sm:gap-4">
        <Choice
          id="sender"
          label="Sender"
          items={senders.map(({ id, name }) => ({ value: id, label: name }))}
          value={sender.id}
          onChange={setSenderId}
        />
        <Choice
          id="event"
          label="Event"
          items={offered.map((one) => ({ value: one.sample, label: one.name }))}
          value={chosen?.sample}
          onChange={setSample}
        />
      </div>
      <div className="space-y-2">
        <p id="how-many" className="text-sm leading-none font-medium">
          How many
        </p>
        <RadioGroup
          aria-labelledby="how-many"
          value={howMany}
          onValueChange={(number: (typeof HOW_MANY)[number]) => {
            setHowMany(number);
          }}
          className="grid-cols-3"
        >
          {HOW_MANY.map((number) => (
            <Label
              key={number}
              className="rounded-lg border p-3 hover:bg-muted/50 has-data-checked:border-ring has-data-checked:bg-muted"
            >
              <RadioGroupItem value={number} />
              {number}
            </Label>
          ))}
        </RadioGroup>
      </div>
      <div className="space-y-3">
        <p className="text-sm break-words text-muted-foreground">
          {sender.apps.length === 0
            ? `No app gets events from ${sender.name}, so ${howMany === 1 ? "this is" : "these are"} only saved.`
            : `${howMany === 1 ? "This goes" : "These go"} to ${list.format(sender.apps.map(({ name }) => name))}.`}
        </p>
        <WorkingButton
          size="lg"
          isWorking={isSending || isReading || isUnderWay}
          workingText="Sending"
          onClick={() => {
            if (ownApps.length > 0) setAsking("first");
            else void send();
          }}
        >
          Send
        </WorkingButton>
      </div>
      <Dialog
        open={isQuestionOpen}
        onOpenChange={(isOpen) => {
          if (!isOpen) setAsking(undefined);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="pr-8 leading-snug break-words">
              Send {count(howMany, "sample event")} to{" "}
              {list.format(sender.apps.map(({ name }) => name))}?
            </DialogTitle>
            <DialogDescription>
              {list.format(ownApps.map(({ name }) => name))}{" "}
              {ownApps.length === 1 ? "is your own app" : "are your own apps"}{" "}
              and may refuse sample events, because no sender has signed them.
              After {rules.failuresInARowBeforePause} refusals in a row by an
              app, we hold the real events from {sender.name} for that app too,
              until it accepts one again.
            </DialogDescription>
          </DialogHeader>
          {asking === "again" && warning}
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>
              Cancel
            </DialogClose>
            <Button onClick={() => void send()}>
              Send {count(howMany, "event")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {!(isQuestionOpen && asking === "again") && warning}
      {last && !problem && (
        <div className={cn(!isLastShown && "invisible")}>
          <Result
            batch={last}
            name={samples.find((one) => one.sample === last.sample)?.name}
            timeZone={timeZone}
          />
        </div>
      )}
    </div>
  );
}

/** Every answer but a server error is given before the first event goes out. */
function findProblem(status: number | undefined, senderName: string) {
  if (status === 204) return undefined;
  if (status === APPS_CHANGED)
    return `Nothing was sent. The apps that get events from ${senderName} have just changed.`;
  if (status === 0)
    return "Nothing was sent, because you are signed out. Reload the page to sign in.";
  if (status !== undefined && status < 500)
    return "Nothing was sent. Reload the page and try again.";
  return "No result came back, so some of these may not be sent. Look at the Events page before you send again.";
}

function Choice<Value extends string>({
  id,
  label,
  items,
  value,
  onChange,
}: {
  id: string;
  label: string;
  items: { value: Value; label: string }[];
  value: Value | undefined;
  onChange: (value: Value) => void;
}) {
  return (
    <div className="min-w-0 space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <Select
        items={items}
        value={value}
        onValueChange={(picked: Value | null) => {
          if (picked) onChange(picked);
        }}
      >
        <SelectTrigger id={id} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {items.map((one) => (
            <SelectItem key={one.value} value={one.value}>
              {one.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function Result({
  batch,
  name,
  timeZone,
}: {
  batch: Batch;
  name: string | undefined;
  timeZone: string;
}) {
  const { id, askedFor, sentAt, sender, unfinished } = batch;
  const refused = batch.refused ?? 0;
  const seconds = Math.max((batch.tookMs ?? 0) / 1000, 0.1).toFixed(1);
  const inList = unfinished ? unfinished.saved : (batch.accepted ?? 0);
  return (
    <div role="status" className="space-y-1 text-sm">
      {unfinished ? (
        <p>
          {unfinished.isStopped ? "Stopped at" : "Sending\u2026"} {inList} of{" "}
          {count(askedFor, "event")}.
        </p>
      ) : (
        <p>
          Sent {count(askedFor, "event")} in {seconds} seconds. {inList}{" "}
          accepted,{" "}
          <span className={cn(refused > 0 && "text-trouble")}>
            {refused} refused
          </span>
          .
        </p>
      )}
      <p className="break-words text-muted-foreground">
        {name}, from {sender.name},{" "}
        <span className="font-mono text-xs">{when(sentAt, timeZone)}</span>
      </p>
      {inList > 0 && (
        <Link
          href={eventsHref({ batch: id, show: 100 })}
          prefetch={false}
          className="inline-flex items-center gap-1.5 underline underline-offset-4"
        >
          {inList === 1
            ? "See this event"
            : `See these ${count(inList, "event")}`}
          <LinkSpinner />
        </Link>
      )}
    </div>
  );
}
