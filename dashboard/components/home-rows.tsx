import type { findHome } from "database/home";
import { cn } from "cn";
import { ChevronRight } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { buttonVariants } from "@/components/ui/button";
import { resumeApp, tryAppNow } from "@/lib/actions";
import { eventsHref } from "@/lib/events-address";
import { homeHref } from "@/lib/home-address";
import { when } from "@/lib/when";
import { ActionButton } from "./action-button";
import { CodeNote } from "./code-note";
import { KeepResendNote, ResendSelected } from "./resend-selected";
import { WaitingLink } from "./waiting-link";
import { StatusWord, type Status } from "./status-word";
import { TryNowButton } from "./try-now-button";

type Home = Awaited<ReturnType<typeof findHome>>;
type NeedsYou = Home["needsYou"][number];
type HappeningNow = Home["happeningNow"][number];
type Handled = Home["handled"][number];

const LINE =
  "-mx-2 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 rounded-md px-2 py-1.5 text-sm hover:bg-muted/60";

/** What needs her, what goes on now and what is over: one row for each thing, and no list that is empty. */
export function HomeRows({
  home,
  hasGithubSender,
  timeZone,
}: {
  home: Home;
  hasGithubSender: boolean;
  timeZone: string;
}) {
  return (
    <KeepResendNote>
      <Group title="Needs you" rows={home.needsYou}>
        {(row) => (
          <NeedsYouRow
            row={row}
            hasGithubSender={hasGithubSender}
            timeZone={timeZone}
          />
        )}
      </Group>
      <Group title="Happening now" rows={home.happeningNow}>
        {(row) => (
          <HappeningNowRow row={row} hasGithubSender={hasGithubSender} />
        )}
      </Group>
      <Group
        title={
          home.handled.every(({ isWithoutYou }) => isWithoutYou)
            ? "Handled without you"
            : "Over in the last 24 hours"
        }
        rows={home.handled}
      >
        {(row) => <HandledRow row={row} />}
      </Group>
    </KeepResendNote>
  );
}

function Group<One extends { kind: string; app: { id: string } }>({
  title,
  rows,
  children,
}: {
  title: string;
  rows: One[];
  children: (row: One) => ReactNode;
}) {
  if (rows.length === 0) return null;
  return (
    <section>
      <h2 className="mb-2 text-base font-semibold">
        {title}
        {rows.length > 1 && (
          <span className="ml-2 font-normal text-muted-foreground">
            {rows.length}
          </span>
        )}
      </h2>
      <ul className="divide-y rounded-lg border">
        {rows.map((row) => (
          <li
            key={`${row.kind} ${row.app.id}`}
            className="grid gap-x-4 gap-y-2 px-4 py-3.5 sm:grid-cols-[7.5rem_minmax(0,1fr)_auto]"
          >
            {children(row)}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Row({
  status,
  title,
  facts,
  note,
  side,
  children,
}: {
  status: Status;
  title: string;
  facts: string[];
  note?: ReactNode;
  side: ReactNode;
  children?: ReactNode;
}) {
  return (
    <>
      <div className="text-sm sm:pt-0.5">
        <StatusWord status={status} />
      </div>
      <div className="min-w-0 break-words">
        <h3 className="font-medium">{title}</h3>
        {facts.map((fact) => (
          <p key={fact} className="text-sm text-muted-foreground">
            {fact}
          </p>
        ))}
        {note}
      </div>
      <div className="flex flex-wrap items-start gap-2 sm:max-w-sm sm:justify-end">
        {side}
      </div>
      {children && (
        <div className="min-w-0 border-t pt-2 sm:col-span-2 sm:col-start-2">
          {children}
        </div>
      )}
    </>
  );
}

function NeedsYouRow({
  row,
  hasGithubSender,
  timeZone,
}: {
  row: NeedsYou;
  hasGithubSender: boolean;
  timeZone: string;
}) {
  const { app, title, facts } = row;
  if (row.kind === "stuck") {
    const { resendable } = row;
    const isOne = row.stuck === 1;
    return (
      <Row
        status="Stuck"
        title={title}
        facts={facts}
        side={
          <>
            <ResendSelected
              number={resendable}
              selection={{ filters: { state: "stuck", appId: app.id } }}
              alwaysAsks
              size="default"
            >
              Re-send {isOne ? "it" : resendable === row.stuck && "all "}
              {!isOne && resendable.toLocaleString("en-IN")}
            </ResendSelected>
            {resendable === 0 && (
              <WaitingLink
                href={`/apps/${app.id}`}
                className={buttonVariants()}
              >
                Turn the {row.sendersOff === 1 ? "sender" : "senders"} on
              </WaitingLink>
            )}
            <WaitingLink
              href={eventsHref({ state: "stuck", app: app.id })}
              className={buttonVariants({ variant: "outline" })}
            >
              Look at {isOne ? "it" : "them"} first
            </WaitingLink>
          </>
        }
      >
        <ul>
          {row.events.map((event) => (
            <li key={event.id}>
              <Link
                href={homeHref({ event: event.id })}
                prefetch={false}
                scroll={false}
                className={cn(
                  LINE,
                  "sm:grid-cols-[minmax(0,18rem)_minmax(0,1fr)_auto_1rem]",
                )}
              >
                <span className="truncate">{event.title ?? "Event"}</span>
                <span className="order-last col-span-2 truncate text-muted-foreground sm:order-none sm:col-span-1">
                  {event.customer}
                </span>
                <time
                  dateTime={event.receivedAt.toISOString()}
                  className="font-mono text-xs text-muted-foreground"
                >
                  {when(event.receivedAt, timeZone)}
                </time>
                <Arrow />
              </Link>
            </li>
          ))}
        </ul>
      </Row>
    );
  }
  const { waiting } = row;
  const andSend =
    waiting === 0
      ? ""
      : ` and send ${waiting === 1 ? "it" : `all ${waiting.toLocaleString("en-IN")}`}`;
  return (
    <Row
      status={row.kind === "paused" ? "Paused" : "Stopped trying"}
      title={title}
      facts={facts}
      note={
        row.kind === "stopped" && (
          <CodeNote
            appId={app.id}
            code={row.code}
            hasGithubSender={hasGithubSender}
          />
        )
      }
      side={
        <>
          <ActionButton
            size="default"
            action={resumeApp.bind(null, app.id)}
            workingText={row.kind === "paused" ? "Resuming" : "Sending"}
          >
            {row.kind === "paused" ? `Resume${andSend}` : "Send all"}
          </ActionButton>
          {row.kind === "stopped" && <SeeOutage id={row.outageId} />}
        </>
      }
    />
  );
}

function HappeningNowRow({
  row,
  hasGithubSender,
}: {
  row: HappeningNow;
  hasGithubSender: boolean;
}) {
  const { app, title, facts, outageId } = row;
  return (
    <Row
      status={
        row.kind !== "failing"
          ? row.status
          : row.isRateLimited
            ? "Rate limited"
            : "Failing"
      }
      title={title}
      facts={facts}
      note={
        row.kind === "failing" && (
          <CodeNote
            appId={app.id}
            code={row.code}
            hasGithubSender={hasGithubSender}
          />
        )
      }
      side={
        <>
          {row.kind === "failing" ? (
            row.isTried && (
              <TryNowButton
                variant="outline"
                size="default"
                action={tryAppNow.bind(null, app.id)}
                isBeingTried={row.isBeingTried}
                lastReplyAt={row.lastReplyAt}
              />
            )
          ) : (
            <Numbers {...row} />
          )}
          <SeeOutage id={outageId} />
        </>
      }
    />
  );
}

function HandledRow({ row }: { row: Handled }) {
  const { status, title, facts, outages } = row;
  const [only] = outages;
  return (
    <Row
      status={status}
      title={title}
      facts={facts}
      side={<Numbers {...row} waiting={0} />}
    >
      {only && outages.length === 1 ? (
        <Link
          href={homeHref({ outage: only.id })}
          prefetch={false}
          scroll={false}
          className={LINE}
        >
          See what happened, minute by minute
          <Arrow isAlwaysShown />
        </Link>
      ) : (
        <ul>
          {outages.map((outage) => (
            <li key={outage.id}>
              <Link
                href={homeHref({ outage: outage.id })}
                prefetch={false}
                scroll={false}
                className={cn(
                  LINE,
                  "sm:grid-cols-[13rem_minmax(0,1fr)_auto_1rem]",
                )}
              >
                <span className="font-mono text-xs leading-5">
                  {outage.when}
                </span>
                <span className="order-last text-muted-foreground sm:order-none">
                  {outage.lasted}
                </span>
                <span className="tabular-nums">
                  {outage.waited.toLocaleString("en-IN")} waited
                </span>
                <Arrow />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Row>
  );
}

function Numbers({
  waited,
  delivered,
  waiting,
  stuck,
  stillStuck,
}: Pick<Handled, "waited" | "delivered" | "stuck" | "stillStuck"> & {
  waiting: number;
}) {
  return (
    <p className="flex flex-wrap gap-x-4 text-sm tabular-nums sm:pt-0.5">
      <span>{waited.toLocaleString("en-IN")} waited</span>
      <span>
        {delivered === waited
          ? "all delivered"
          : `${delivered.toLocaleString("en-IN")} delivered`}
      </span>
      {waiting > 0 && (
        <span className="font-medium text-warn">
          {waiting.toLocaleString("en-IN")} waiting
        </span>
      )}
      {stuck > 0 && (
        <span className={cn(stillStuck > 0 && "font-semibold text-trouble")}>
          {stuck.toLocaleString("en-IN")} stuck
        </span>
      )}
    </p>
  );
}

const SeeOutage = ({ id }: { id: string }) => (
  <WaitingLink
    href={homeHref({ outage: id })}
    scroll={false}
    className={buttonVariants({ variant: "outline" })}
  >
    See what is happening
  </WaitingLink>
);

const Arrow = ({ isAlwaysShown = false }: { isAlwaysShown?: boolean }) => (
  <ChevronRight
    aria-hidden
    className={cn(
      "size-4 text-muted-foreground/60",
      !isAlwaysShown && "hidden sm:block",
    )}
  />
);
