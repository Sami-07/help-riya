import { findApp } from "database/app";
import { MINUTES_BEFORE_FAILING_MESSAGE } from "database/controls";
import { findFailingMessage } from "database/message";
import { listReceipts } from "database/test-app";
import { notFound } from "next/navigation";
import { STATUS_CODES } from "node:http";
import { ActionButton } from "@/components/action-button";
import { ActionForm } from "@/components/action-form";
import { readShown, type ShowParams } from "@/components/show-older";
import { StatusWord, type Status } from "@/components/status-word";
import { TestAppSwitch } from "@/components/test-app-switch";
import { NameField, UrlField } from "@/components/text-field";
import { TickList } from "@/components/tick-list";
import { TryNowButton } from "@/components/try-now-button";
import { WhatCameIn } from "@/components/what-came-in";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { getAccount, getSendersAndApps, prisma } from "@/lib/account";
import { changeApp, pauseApp, resumeApp, tryAppNow } from "@/lib/actions";
import { keepLastGood } from "@/lib/keep-last-good";
import { count, happenedAt, timeSince, when } from "@/lib/time";

export default keepLastGood(async function AppPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: ShowParams;
}) {
  const { id } = await params;
  const limit = await readShown(searchParams);
  const { id: accountId, timeZone } = await getAccount();
  const app = await findApp(prisma, accountId, id);
  if (!app) notFound();
  const { senders } = await getSendersAndApps();
  const routes = senders.map((sender) => ({
    sender,
    route: app.routes.find(({ senderId }) => senderId === sender.id),
  }));
  // Read here and not in a component below, where `keepLastGood` would not see it fail.
  const receipts =
    app.testAppSwitch && (await listReceipts(prisma, accountId, app.id, limit));
  const failingMessage = await findFailingMessage(prisma, accountId, app.id);
  return (
    <div className="max-w-xl space-y-8">
      <div>
        <h1 className="text-3xl font-semibold tracking-tight break-words">
          {app.name}
        </h1>
        <p className="mt-1 font-mono text-xs break-all text-muted-foreground">
          {app.url}
        </p>
        {app.testAppSwitch && (
          <p className="mt-1 text-sm text-muted-foreground">Test app</p>
        )}
      </div>
      <Status app={app} message={failingMessage} timeZone={timeZone} />
      {app.testAppSwitch && (
        <>
          <section className="space-y-3">
            <h2 className="text-base font-semibold">Switch</h2>
            <TestAppSwitch appId={app.id} position={app.testAppSwitch} />
          </section>
          {receipts && <WhatCameIn appId={app.id} {...receipts} />}
        </>
      )}
      <section>
        <h2 className="mb-3 text-base font-semibold">What sends to it</h2>
        <ul className="divide-y rounded-lg border text-sm">
          {routes.map(({ sender, route }) => {
            const { status, text } = describeRoute(app, route, timeZone);
            return (
              <li
                key={sender.id}
                className="flex flex-col gap-1 px-3 py-3 sm:flex-row sm:justify-between sm:gap-6"
              >
                <div className="min-w-0">
                  <p className="font-medium break-words">
                    {sender.name} → {app.name}
                  </p>
                  {text && <p className="text-muted-foreground">{text}</p>}
                </div>
                <StatusWord status={status} />
              </li>
            );
          })}
          {routes.length === 0 && (
            <li className="px-3 py-3 text-muted-foreground">
              No senders yet. Add one, and its events come here.
            </li>
          )}
        </ul>
      </section>
      <section>
        <h2 className="mb-3 text-base font-semibold">Settings</h2>
        <ActionForm
          action={changeApp.bind(null, app.id)}
          button="Save"
          workingText="Saving"
        >
          <NameField key={app.name} defaultValue={app.name} />
          {!app.testAppSwitch && (
            <UrlField key={app.url} defaultValue={app.url} />
          )}
          {senders.length > 0 && (
            <div className="space-y-3">
              <TickList
                key={routes.map(({ route }) => route?.isOn).join()}
                title="Senders it gets events from"
                items={routes.map(({ sender, route }) => ({
                  id: sender.id,
                  name: sender.name,
                  isTicked: route?.isOn ?? false,
                }))}
              />
              <p className="text-sm text-muted-foreground">
                When you untick a sender, its events that are still waiting for
                this app become Not sent.
              </p>
            </div>
          )}
          <fieldset className="space-y-3">
            <legend className="text-sm font-medium">
              Message me after the app has been failing for
            </legend>
            <RadioGroup
              key={app.minutesBeforeFailingMessage}
              name="minutesBeforeFailingMessage"
              defaultValue={String(app.minutesBeforeFailingMessage)}
              aria-label="Message me after the app has been failing for"
              className="flex flex-wrap items-center gap-2"
            >
              {MINUTES_BEFORE_FAILING_MESSAGE.map((minutes) => (
                <Label
                  key={minutes}
                  className="rounded-lg border p-2.5 tabular-nums hover:bg-muted/50 has-data-checked:border-ring has-data-checked:bg-muted"
                >
                  <RadioGroupItem
                    value={String(minutes)}
                    aria-label={count(minutes, "minute")}
                  />
                  {minutes}
                </Label>
              ))}
              <span className="text-sm text-muted-foreground">minutes</span>
            </RadioGroup>
            {app.testAppSwitch && (
              <p className="text-sm text-muted-foreground">
                Test apps start at 1 minute so you can see it quickly. Your own
                apps start at 30.
              </p>
            )}
          </fieldset>
        </ActionForm>
      </section>
      {!app.testAppSwitch && (
        <section className="space-y-2 text-sm">
          <h2 className="text-base font-semibold">For your developer</h2>
          <p>
            Your app may get the same event twice. Ignore an event whose ID you
            have already handled.
          </p>
          <p>
            If your app checks Stripe&apos;s signature, raise its age limit to
            30 days.
          </p>
        </section>
      )}
    </div>
  );
});

type App = NonNullable<Awaited<ReturnType<typeof findApp>>>;
type Route = App["routes"][number];
type FailingMessage = Awaited<ReturnType<typeof findFailingMessage>>;

function Status({
  app,
  message,
  timeZone,
}: {
  app: App;
  message: FailingMessage;
  timeZone: string | null;
}) {
  const { since, waiting, stuck, lastReply } = app;
  const failing = app.routes.filter(({ state }) => state === "paused");
  const isPaused = app.state === "paused_by_owner";
  const hasStopped =
    !isPaused &&
    failing.length > 0 &&
    failing.every(({ checkingStoppedAt }) => checkingStoppedAt);
  const isSendingAgain = app.routes.some((route) => route.isSendingAgain);
  const status = isPaused
    ? "Paused by you"
    : app.state === "failing"
      ? "Failing"
      : isSendingAgain
        ? "Sending again"
        : "Working";
  return (
    <section className="space-y-4">
      <div className="space-y-1">
        <h2 className="flex flex-wrap items-center gap-x-1.5 text-xl leading-snug">
          <StatusWord status={status} />
          {since && <span>since {when(since, timeZone)}</span>}
        </h2>
        {hasStopped && since && (
          <p>
            {app.name} has failed for {timeSince(since)} and we have stopped
            trying. {areSaved(waiting)} Press Resume when the app is fixed.
          </p>
        )}
        {app.state === "failing" && !hasStopped && (
          <p>{describeChecks(failing, message, timeZone)}</p>
        )}
        {isPaused && (
          <p>
            We send it nothing until you press Resume. New events are saved.
          </p>
        )}
        <p>
          <span className={waiting > 0 ? "font-medium text-warn" : ""}>
            {count(waiting, "event")} waiting
          </span>
          ,{" "}
          <span className={stuck > 0 ? "font-medium text-trouble" : ""}>
            {stuck} stuck
          </span>
          .
        </p>
        {lastReply?.finishedAt && (
          <p className="break-words">
            Last reply:{" "}
            {lastReply.reason ??
              [lastReply.replyCode, STATUS_CODES[lastReply.replyCode ?? 0]]
                .join(" ")
                .trim()}
            , {when(lastReply.finishedAt, timeZone, true)}.
          </p>
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        {app.state === "failing" && (
          <TryNowButton
            action={tryAppNow.bind(null, app.id)}
            isBeingTried={failing.some((route) => route.isBeingChecked)}
            lastReplyAt={failing
              .map((route) => route.lastReply?.finishedAt?.toISOString())
              .join()}
            variant={hasStopped ? "outline" : "default"}
          />
        )}
        {app.state !== "working" && (
          <ActionButton
            variant={
              app.state === "failing" && !hasStopped ? "outline" : "default"
            }
            action={resumeApp.bind(null, app.id)}
            workingText="Resuming"
          >
            Resume
          </ActionButton>
        )}
        {!isPaused && (
          <ActionButton
            variant="outline"
            action={pauseApp.bind(null, app.id)}
            workingText="Pausing"
          >
            Pause
          </ActionButton>
        )}
      </div>
      {app.state === "failing" && (
        <p className="text-sm text-muted-foreground">
          Try now sends one waiting event
          {failing.length > 1 && " from each failing sender"} to see if the app
          works again. Resume sends them all.
        </p>
      )}
    </section>
  );
}

function describeRoute(
  app: App,
  route: Route | undefined,
  timeZone: string | null,
): { status: Status; text?: string } {
  if (!route?.isOn)
    return {
      status: "Off",
      ...(route?.turnedOffAt && {
        text: `Off since ${when(route.turnedOffAt, timeZone)}.`,
      }),
    };
  if (app.pausedByOwnerAt) return { status: "Paused by you" };
  if (route.checkingStoppedAt)
    return {
      status: "Stopped trying",
      text: `${areSaved(route.waiting)} Press Resume to send them.`,
    };
  if (route.secondsBetweenChecks !== null)
    return {
      status: "Failing",
      text: weTryAgain(route.secondsBetweenChecks),
    };
  return { status: route.isSendingAgain ? "Sending again" : "Working" };
}

/** How often we check the app, and when its owner hears or heard about it. */
function describeChecks(
  failing: Route[],
  message: FailingMessage,
  timeZone: string | null,
) {
  const often = weTryAgain(
    Math.min(...failing.map((route) => route.secondsBetweenChecks ?? Infinity)),
  );
  if (!message) return often;
  const { dueAt, sentAt, isEmailed } = message;
  if (sentAt)
    return `We ${isEmailed ? "emailed you" : "posted a message here"} ${happenedAt(sentAt, timeZone)}. ${often}`;
  // It goes out at the next look, a few seconds from now.
  if (dueAt <= new Date()) return often;
  return `${often} If it is still failing at ${when(dueAt, timeZone)}, we will ${isEmailed ? "email you" : "post a message here"}.`;
}

function weTryAgain(everySeconds: number) {
  const minutes = everySeconds / 60;
  return `We try again every ${minutes === 1 ? "minute" : count(minutes, "minute")}.`;
}

const areSaved = (events: number) =>
  `${count(events, "event")} ${events === 1 ? "is" : "are"} saved.`;
