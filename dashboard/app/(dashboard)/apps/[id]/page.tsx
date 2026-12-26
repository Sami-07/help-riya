import { findApp } from "database/app";
import { MINUTES_BEFORE_FAILING_MESSAGE } from "database/controls";
import { findAppCodeLine, findRepositories } from "database/merge";
import { findFailingMessage } from "database/message";
import { findEventPanel } from "database/event-panel";
import { findBesideInOutage, findOutages } from "database/outage";
import { findOutagePanel } from "database/outage-panel";
import { listReceipts } from "database/test-app";
import { count, failingWord } from "database/words";
import { cn } from "cn";
import Link from "next/link";
import { notFound } from "next/navigation";
import { STATUS_CODES } from "node:http";
import { ActionButton } from "@/components/action-button";
import { ActionForm } from "@/components/action-form";
import { CodeNote } from "@/components/code-note";
import { RepositoryPicker } from "@/components/repository-picker";
import { EventPanel, NewerOlder } from "@/components/event-panel";
import { OutagePanel } from "@/components/outage-panel";
import { ResendSelected } from "@/components/resend-selected";
import { readShown } from "@/components/show-older";
import { StatusDot, StatusWord, type Status } from "@/components/status-word";
import { TestAppSwitch } from "@/components/test-app-switch";
import { NameField, UrlField } from "@/components/text-field";
import { TickList } from "@/components/tick-list";
import { TryNowButton } from "@/components/try-now-button";
import { WhatCameIn } from "@/components/what-came-in";
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table";
import { WaitPicker } from "@/components/wait-picker";
import { getAccount, getSendersAndApps, prisma } from "@/lib/account";
import {
  changeApp,
  changeWait,
  pauseApp,
  resumeApp,
  tryAppNow,
} from "@/lib/actions";
import {
  areSaved,
  countStuckToResend,
  hasStoppedTrying,
  isSendingAgain,
  tellButtons,
  tellResume,
  tellState,
  tellStoppedTrying,
  tryAgain,
  type App,
} from "@/lib/app-status";
import { homeHref, readHomeAddress } from "@/lib/home-address";
import { keepLastGood } from "@/lib/keep-last-good";
import { fromTo, happenedAt, howLong, when } from "@/lib/time";

export default keepLastGood(async function AppPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  const limit = await readShown(searchParams);
  const {
    outage: outageId,
    event: eventId,
    show,
  } = readHomeAddress(await searchParams);
  const { id: accountId, timeZone } = await getAccount();
  const app = await findApp(prisma, accountId, id);
  if (!app) notFound();
  const { senders } = await getSendersAndApps();
  const hasGithubSender = senders.some(({ kind }) => kind === "github");
  const routes = senders.map((sender) => ({
    sender,
    route: app.routes.find(({ senderId }) => senderId === sender.id),
  }));
  const outages = await findOutages(prisma, accountId, app.id);
  // Read here and not in a component below, where `keepLastGood` would not see it fail.
  const receipts =
    app.testAppSwitch && (await listReceipts(prisma, accountId, app.id, limit));
  const failingMessage = await findFailingMessage(prisma, accountId, app.id);
  const repositories = await findRepositories(prisma, accountId);
  const code = await findAppCodeLine(prisma, app);
  const zone = timeZone ?? "UTC";
  const outage = outageId
    ? await findOutagePanel(prisma, accountId, outageId, zone, show)
    : null;
  const event =
    outage && eventId
      ? await findEventPanel(prisma, accountId, eventId, zone)
      : null;
  const beside =
    outage && event && (await findBesideInOutage(prisma, outage.id, event.id));
  const hrefTo = (event: string | null | undefined) =>
    event ? homeHref({ app: app.id, outage: outageId, show, event }) : null;
  const failing = app.routes.filter((route) => route.state === "paused");
  const tryNow = app.state === "failing" && {
    isBeingTried: failing.some((route) => route.isBeingChecked),
    lastReplyAt: failing
      .map((route) => route.lastReply?.finishedAt?.toISOString())
      .join(),
  };
  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_20rem]">
      <div className="min-w-0 space-y-4">
        <div>
          <h1 className="flex gap-2 text-xl font-semibold">
            <StatusDot
              status={
                hasStoppedTrying(app)
                  ? "Stopped trying"
                  : isSendingAgain(app)
                    ? "Sending again"
                    : STATUS_OF[app.state]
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
          tryNow={tryNow}
          message={failingMessage}
          code={code}
          hasGithubSender={hasGithubSender}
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
                        <Link
                          href={homeHref({ app: app.id, outage: outage.id })}
                          prefetch={false}
                          scroll={false}
                          className="hover:underline"
                        >
                          {fromTo(outage.startedAt, outage.overAt, timeZone)}
                        </Link>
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
              <TestAppSwitch
                appId={app.id}
                position={app.testAppSwitch}
                waitSeconds={app.testAppWaitSeconds}
              />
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
              legend="Message me after the app has been failing for"
              value={app.minutesBeforeFailingMessage}
              choices={MINUTES_BEFORE_FAILING_MESSAGE.map((minutes) => ({
                value: minutes,
                label: String(minutes),
                name: count(minutes, "minute"),
              }))}
              unit="minutes"
              action={changeWait.bind(null, app.id)}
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
            <RepositoryPicker
              appId={app.id}
              labelledBy="repository"
              repositoryId={app.repositoryId}
              repositories={repositories}
              hasGithubSender={hasGithubSender}
              canRemove
            />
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
      {outage && !event && (
        <OutagePanel
          outage={outage}
          hasGithubSender={hasGithubSender}
          timeZone={zone}
          show={show}
          onPageOfApp={app.id}
          tryNow={
            !outage.endedAt && !hasStoppedTrying(app) && tryNow
              ? tryNow
              : undefined
          }
        />
      )}
      {outage && event && (
        <EventPanel
          event={event}
          timeZone={zone}
          closeHref={homeHref({ app: app.id, outage: outage.id, show })}
          failureHref={homeHref({ app: app.id, outage: outage.id, show })}
          beside={
            <NewerOlder
              newerHref={hrefTo(beside?.newer)}
              olderHref={hrefTo(beside?.older)}
              position={
                beside
                  ? `${inFull(beside.place)} of ${inFull(beside.count)}`
                  : null
              }
            />
          }
        />
      )}
    </div>
  );
});

type Route = App["routes"][number];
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
  tryNow,
  message,
  code,
  hasGithubSender,
  timeZone,
}: {
  app: App;
  tryNow: { isBeingTried: boolean; lastReplyAt: string } | false;
  message: FailingMessage;
  code: Awaited<ReturnType<typeof findAppCodeLine>>;
  hasGithubSender: boolean;
  timeZone: string | null;
}) {
  const { state, lastReply } = app;
  const isPaused = state === "paused_by_owner";
  const hasStopped = hasStoppedTrying(app);
  const stoppedTrying = tellStoppedTrying(app);
  const stuck = countStuckToResend(app);
  const aboutMessage =
    state === "failing" &&
    !hasStopped &&
    describeMessage(message, app.isRateLimited, timeZone);
  return (
    <section className="rounded-lg border p-3 text-sm">
      <h2 className="flex flex-wrap gap-x-3 font-medium">
        {isSendingAgain(app) && <StatusWord status="Sending again" />}
        <span>{tellState(app, timeZone)}</span>
      </h2>
      <div className="mt-1 space-y-1">
        {stoppedTrying && <p>{stoppedTrying}</p>}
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
        <CodeNote
          appId={app.id}
          code={code}
          hasGithubSender={hasGithubSender}
        />
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        {tryNow && (
          <TryNowButton
            {...tryNow}
            action={tryAppNow.bind(null, app.id)}
            variant={hasStopped ? "outline" : "default"}
          />
        )}
        {/* Always here, so that its answer stays when nothing is left to re-send. */}
        <ResendSelected
          number={stuck}
          selection={{ filters: { state: "stuck", appId: app.id } }}
          alwaysAsks
          size="lg"
        >
          Re-send {inFull(stuck)} stuck
        </ResendSelected>
        {state !== "working" && (
          <ActionButton
            variant={state === "failing" && !hasStopped ? "outline" : "default"}
            action={resumeApp.bind(null, app.id)}
            workingText={state === "failing" ? "Sending" : "Resuming"}
          >
            {tellResume(app)}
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
        <p className="mt-3 text-muted-foreground">{tellButtons(app)}</p>
      )}
    </section>
  );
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
    return {
      status: route.isRateLimited ? "Rate limited" : "Failing",
      text: tryAgain(route, timeZone),
    };
  return { status: route.isSendingAgain ? "Sending again" : "Working" };
}

/** When the owner of a failing app hears or heard about it. */
function describeMessage(
  message: FailingMessage,
  isRateLimited: boolean,
  timeZone: string | null,
) {
  if (!message) return null;
  const { dueAt, sentAt, isEmailed } = message;
  if (sentAt)
    return `We ${isEmailed ? "emailed you" : "posted a message here"} ${happenedAt(sentAt, timeZone)}.`;
  // It goes out at the next look, a few seconds from now.
  if (dueAt <= new Date()) return null;
  return `If it is still ${failingWord(isRateLimited)} at ${when(dueAt, timeZone)}, we will ${isEmailed ? "email you" : "post a message here"}.`;
}

const inFull = (number: number) => number.toLocaleString("en-IN");
