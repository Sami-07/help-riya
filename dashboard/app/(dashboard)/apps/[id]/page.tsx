import { findApp } from "database/app";
import { MINUTES_BEFORE_FAILING_MESSAGE } from "database/controls";
import { findCodeLine, findRepositories } from "database/merge";
import { findFailingMessage } from "database/message";
import { findOutages } from "database/outage";
import { listReceipts } from "database/test-app";
import { cn } from "cn";
import { notFound } from "next/navigation";
import { STATUS_CODES } from "node:http";
import { ActionButton } from "@/components/action-button";
import { ActionForm } from "@/components/action-form";
import { CodeNote } from "@/components/code-note";
import { RepositoryPicker } from "@/components/repository-picker";
import { readShown, type ShowParams } from "@/components/show-older";
import { StatusDot, StatusWord, type Status } from "@/components/status-word";
import { TestAppSwitch } from "@/components/test-app-switch";
import { NameField, UrlField } from "@/components/text-field";
import { TickList } from "@/components/tick-list";
import { TryNowButton } from "@/components/try-now-button";
import { WhatCameIn } from "@/components/what-came-in";
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table";
import { WaitPicker } from "@/components/wait-picker";
import { getAccount, getSendersAndApps, prisma } from "@/lib/account";
import { changeApp, pauseApp, resumeApp, tryAppNow } from "@/lib/actions";
import { keepLastGood } from "@/lib/keep-last-good";
import {
  count,
  fromTo,
  happenedAt,
  howLong,
  timeSince,
  when,
} from "@/lib/time";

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
  const outages = (await findOutages(prisma, accountId)).filter(
    (outage) => outage.app.id === app.id,
  );
  // Read here and not in a component below, where `keepLastGood` would not see it fail.
  const receipts =
    app.testAppSwitch && (await listReceipts(prisma, accountId, app.id, limit));
  const failingMessage = await findFailingMessage(prisma, accountId, app.id);
  const repositories = await findRepositories(prisma, accountId);
  const [openOutage] = app.outages;
  // An app that is Working can still have events of its outage to send.
  const code =
    app.state !== "working" && openOutage
      ? await findCodeLine(prisma, accountId, openOutage.id, "failingSince")
      : null;
  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_20rem]">
      <div className="min-w-0 space-y-4">
        <div>
          <h1 className="flex gap-2 text-xl font-semibold">
            <StatusDot
              status={
                hasStoppedTrying(app) ? "Stopped trying" : STATUS_OF[app.state]
              }
              className="mt-2.25 size-2.5"
            />
            <span className="min-w-0 break-words">{app.name}</span>
          </h1>
          <p className="font-mono text-xs break-all text-muted-foreground">
            {app.url}
          </p>
          {app.testAppSwitch && (
            <p className="text-sm text-muted-foreground">Test app</p>
          )}
        </div>
        <Status
          app={app}
          lastOutage={outages[0]}
          message={failingMessage}
          code={code}
          timeZone={timeZone}
        />
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Stat label="Arrived, 24 hours" value={app.last24Hours.arrived} />
          <Stat label="Delivered" value={app.last24Hours.delivered} />
          <Stat label="Waiting" value={app.waiting} tone="text-warn" />
          <Stat label="Stuck" value={app.stuck} tone="text-trouble" />
        </div>
        <section className="space-y-2">
          <h2 className="text-sm font-semibold">What sends to it</h2>
          <ul className="divide-y rounded-lg border text-sm">
            {routes.map(({ sender, route }) => {
              const { status, text } = describeRoute(app, route, timeZone);
              return (
                <li
                  key={sender.id}
                  className="grid gap-x-4 gap-y-1 px-3 py-2.5 sm:grid-cols-[8rem_1fr]"
                >
                  <StatusWord status={status} />
                  <div className="min-w-0">
                    <p className="font-medium break-words">
                      {sender.name} → {app.name}
                    </p>
                    {text && <p className="text-muted-foreground">{text}</p>}
                  </div>
                </li>
              );
            })}
            {routes.length === 0 && (
              <li className="px-3 py-2.5 text-muted-foreground">
                No senders yet. Add one, and its events come here.
              </li>
            )}
          </ul>
        </section>
        {outages.length > 0 && (
          <section className="space-y-2">
            <h2 className="text-sm font-semibold">
              When it failed, last 24 hours
            </h2>
            <div className="rounded-lg border">
              <Table>
                <TableBody>
                  {outages.map((outage) => (
                    <TableRow key={outage.id}>
                      <TableCell className="px-3 py-1.5 font-mono text-xs whitespace-normal">
                        {fromTo(outage.startedAt, outage.overAt, timeZone)}
                      </TableCell>
                      <TableCell className="px-3 py-1.5 whitespace-normal">
                        {howLong(outage.lastedMs)}
                      </TableCell>
                      <TableCell className="px-3 py-1.5 text-right tabular-nums">
                        {inFull(outage.waited)} waited
                      </TableCell>
                      <TableCell className="px-3 py-1.5 text-right tabular-nums">
                        {inFull(outage.stuck)} stuck
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </section>
        )}
        {app.testAppSwitch && (
          <>
            <section className="space-y-2">
              <h2 className="text-sm font-semibold">Switch</h2>
              <TestAppSwitch appId={app.id} position={app.testAppSwitch} />
            </section>
            {receipts && <WhatCameIn appId={app.id} {...receipts} />}
          </>
        )}
      </div>
      <div className="min-w-0 space-y-4 text-sm">
        <section className="space-y-5 rounded-lg border p-3">
          <div>
            <h2 className="mb-3 font-semibold">Settings</h2>
            <WaitPicker
              appId={app.id}
              minutes={app.minutesBeforeFailingMessage}
              choices={MINUTES_BEFORE_FAILING_MESSAGE}
            />
            {app.testAppSwitch && (
              <p className="mt-1.5 text-muted-foreground">
                Test apps start at 1 minute so you can see it quickly. Your own
                apps start at 30.
              </p>
            )}
          </div>
          <div className="space-y-1.5">
            <h3 id="repository">Code for this app lives in</h3>
            {repositories.length > 0 ? (
              <RepositoryPicker
                appId={app.id}
                labelledBy="repository"
                repositoryId={app.repositoryId}
                repositories={repositories}
                canRemove
              />
            ) : (
              <p className="text-muted-foreground">
                Nothing to pick yet.{" "}
                {senders.some(({ kind }) => kind === "github")
                  ? "Each GitHub repository shows here from its first event. In GitHub, the webhook's content type must be application/json."
                  : "Add GitHub as a sender, and each repository shows here from its first event."}
              </p>
            )}
          </div>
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
                <p className="text-muted-foreground">
                  When you untick a sender, its events that are still waiting
                  for this app become Not sent.
                </p>
              </div>
            )}
          </ActionForm>
        </section>
        {!app.testAppSwitch && (
          <section className="space-y-2 rounded-lg border p-3">
            <h2 className="font-semibold">For your developer</h2>
            <p>
              Your app may get the same event twice. Ignore an event whose ID
              you have already handled.
            </p>
            <p>
              If your app checks Stripe&apos;s signature, raise its age limit to
              30 days.
            </p>
          </section>
        )}
      </div>
    </div>
  );
});

type App = NonNullable<Awaited<ReturnType<typeof findApp>>>;
type Route = App["routes"][number];
type Outage = Awaited<ReturnType<typeof findOutages>>[number];
type FailingMessage = Awaited<ReturnType<typeof findFailingMessage>>;

const STATUS_OF = {
  working: "Working",
  failing: "Failing",
  paused_by_owner: "Paused by you",
} as const;

function Stat({
  label,
  value,
  tone,
}: {
  label: string;
  value: number;
  tone?: string;
}) {
  return (
    <div className="rounded-md border px-3 py-2">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div
        className={cn("text-lg font-semibold tabular-nums", value > 0 && tone)}
      >
        {inFull(value)}
      </div>
    </div>
  );
}

function Status({
  app,
  lastOutage,
  message,
  code,
  timeZone,
}: {
  app: App;
  lastOutage: Outage | undefined;
  message: FailingMessage;
  code: Awaited<ReturnType<typeof findCodeLine>>;
  timeZone: string | null;
}) {
  const { state, since, waiting, lastReply } = app;
  const failing = app.routes.filter((route) => route.state === "paused");
  const isPaused = state === "paused_by_owner";
  const hasStopped = hasStoppedTrying(app);
  const aboutMessage =
    state === "failing" && !hasStopped && describeMessage(message, timeZone);
  return (
    <section className="rounded-lg border p-3 text-sm">
      <h2 className="font-medium">
        {state === "working" ? (
          <Working app={app} lastOutage={lastOutage} timeZone={timeZone} />
        ) : (
          <>
            {STATUS_OF[state]}
            {since && ` since ${when(since, timeZone)}`}.{" "}
            {!isPaused && tryAgain(sharedPace(failing))}
          </>
        )}
      </h2>
      <div className="mt-1 space-y-1">
        {hasStopped && since && (
          <p>
            {app.name} has failed for {timeSince(since)} and we have stopped
            trying. {areSaved(waiting)}
          </p>
        )}
        {aboutMessage && <p>{aboutMessage}</p>}
        {isPaused && (
          <p>
            We send it nothing until you press Resume. New events are saved.
          </p>
        )}
        {lastReply?.finishedAt && (
          <p className="break-words">
            {lastReply.replyCode === null
              ? "Last try: "
              : "Last reply from the app: "}
            {lastReply.reason ??
              [lastReply.replyCode, STATUS_CODES[lastReply.replyCode ?? 0]]
                .join(" ")
                .trim()}
            , {when(lastReply.finishedAt, timeZone, true)}.
          </p>
        )}
        <CodeNote appId={app.id} code={code} />
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        {state === "failing" && (
          <TryNowButton
            action={tryAppNow.bind(null, app.id)}
            isBeingTried={failing.some((route) => route.isBeingChecked)}
            lastReplyAt={failing
              .map((route) => route.lastReply?.finishedAt?.toISOString())
              .join()}
            variant={hasStopped ? "outline" : "default"}
          />
        )}
        {state !== "working" && (
          <ActionButton
            variant={state === "failing" && !hasStopped ? "outline" : "default"}
            action={resumeApp.bind(null, app.id)}
            workingText="Resuming"
          >
            {isPaused && waiting > 0
              ? `Resume and send ${inFull(waiting)}`
              : "Resume"}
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
      {state === "failing" && (
        <p className="mt-3 text-muted-foreground">
          Try now sends one waiting event
          {failing.length > 1 && " from each failing sender"} to see if the app
          works again. Resume sends them all.
        </p>
      )}
    </section>
  );
}

/** When we still try one of its senders, it is Failing. */
const hasStoppedTrying = ({ state, routes }: App) =>
  state === "failing" &&
  routes.every((route) => route.state === "sending" || route.checkingStoppedAt);

function Working({
  app: { routes, last24Hours },
  lastOutage,
  timeZone,
}: {
  app: App;
  lastOutage: Outage | undefined;
  timeZone: string | null;
}) {
  // She pressed Resume, and the app has not answered since.
  if (lastOutage && !lastOutage.overAt)
    return <StatusWord status="Trying again" />;
  if (routes.some(({ isSendingAgain }) => isSendingAgain))
    return <StatusWord status="Sending again" />;
  if (lastOutage?.overAt)
    return `Working since ${when(lastOutage.overAt, timeZone)}.`;
  if (last24Hours.hasFailedTry) return "Working.";
  return "Working. No failed delivery in the last 24 hours.";
}

/** How often each of these is tried, or null when that is not the same for all of them. */
function sharedPace(failing: Route[]) {
  const [pace = null, ...others] = new Set(
    failing.map(({ secondsBetweenChecks }) => secondsBetweenChecks),
  );
  return others.length === 0 ? pace : null;
}

function tryAgain(seconds: number | null) {
  if (seconds === null) return undefined;
  const minutes = seconds / 60;
  return `We try again every ${minutes === 1 ? "minute" : count(minutes, "minute")}.`;
}

function describeRoute(
  app: App,
  route: Route | undefined,
  timeZone: string | null,
): { status: Status; text?: string | undefined } {
  if (!route?.isOn)
    return {
      status: "Off",
      ...(route?.turnedOffAt && {
        text: `Off since ${when(route.turnedOffAt, timeZone)}.`,
      }),
    };
  if (app.pausedByOwnerAt) return { status: "Paused by you" };
  if (route.checkingStoppedAt)
    return { status: "Stopped trying", text: areSaved(route.waiting) };
  if (route.state === "paused")
    return { status: "Failing", text: tryAgain(route.secondsBetweenChecks) };
  return { status: route.isSendingAgain ? "Sending again" : "Working" };
}

/** When the owner of a failing app hears or heard about it. */
function describeMessage(message: FailingMessage, timeZone: string | null) {
  if (!message) return null;
  const { dueAt, sentAt, isEmailed } = message;
  if (sentAt)
    return `We ${isEmailed ? "emailed you" : "posted a message here"} ${happenedAt(sentAt, timeZone)}.`;
  // It goes out at the next look, a few seconds from now.
  if (dueAt <= new Date()) return null;
  return `If it is still failing at ${when(dueAt, timeZone)}, we will ${isEmailed ? "email you" : "post a message here"}.`;
}

const areSaved = (events: number) =>
  `${count(events, "event")} ${events === 1 ? "is" : "are"} saved. Press Resume when the app is fixed.`;

const inFull = (number: number) => number.toLocaleString("en-IN");
