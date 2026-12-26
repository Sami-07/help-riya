import type { findHome } from "database/home";
import type { findHomeTable } from "database/home-table";
import {
  clock,
  failingWord,
  fromTo,
  howLong,
  replyInWords,
  time as timeOf,
} from "database/words";
import { cn } from "cn";
import { ChevronRight } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cutBar } from "@/lib/bar";
import { eventsHref } from "@/lib/events-address";
import { homeHref } from "@/lib/home-address";
import { StatusDot, type Status } from "./status-word";

type Home = Awaited<ReturnType<typeof findHome>>;
type Table = Awaited<ReturnType<typeof findHomeTable>>;
type App = Table["apps"][number];
type Row = App["rows"][number];
type Part = Row["parts"][number];
type Failure = App["failures"][number];
type Day = Pick<Table, "from" | "to"> & { timeZone: string };

const QUARTER_MS = 15 * 60_000;
// Below this width of the table its columns do not fit beside each other, and a row stacks.
const ROW =
  "grid gap-x-3 px-3 @min-[60rem]:grid-cols-[7rem_minmax(10rem,1fr)_4rem_4.5rem_4rem_3.5rem_11rem] @min-[60rem]:items-center";
const HATCHED =
  "bg-track bg-[image:repeating-linear-gradient(135deg,var(--trouble)_0_3px,transparent_3px_7px)]";
const BLANK = "bg-muted-foreground/30";

/** One group for each app and one row for each sender that goes to it: how its last 24 hours went. */
export function HomeTable({
  table: { from, to, apps },
  home,
  timeZone,
}: {
  table: Table;
  home: Home;
  timeZone: string;
}) {
  // Home's sentence above says that there are none.
  if (apps.length === 0) return null;
  const day = { from, to, timeZone };
  const kinds = new Set(
    apps.flatMap(({ rows }) =>
      rows.flatMap(({ parts }) => parts.map(({ kind }) => kind)),
    ),
  );
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-1">
        <h2 className="text-base font-semibold">Your apps, last 24 hours</h2>
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <Key look="w-5 rounded-sm bg-track">delivering</Key>
          <Key look="w-2 bg-warn">every delivery failed</Key>
          {kinds.has("paused_by_owner") && (
            <Key look={cn("w-5", HATCHED)}>paused by you</Key>
          )}
          {(kinds.has("not_set_up") || kinds.has("off")) && (
            <Key look={cn("w-5 rounded-sm", BLANK)}>not set up yet, or off</Key>
          )}
        </ul>
      </div>
      <p className="text-sm text-muted-foreground">
        The counts are of the events that arrived in these 24 hours. An older
        one can still be waiting or stuck.
      </p>
      <div className="@container rounded-lg border text-sm">
        <div className={cn(ROW, "border-b py-2 text-xs text-muted-foreground")}>
          <div className="hidden @min-[60rem]:block">From</div>
          <Axis day={day} />
          <Cell>Arrived</Cell>
          <Cell>Delivered</Cell>
          <Cell>Waiting</Cell>
          <Cell>Stuck</Cell>
          <div className="hidden @min-[60rem]:block">Last reply</div>
        </div>
        <TooltipProvider>
          {apps.map((app) => (
            <AppRows
              key={app.id}
              app={app}
              status={statusOf(app, home)}
              day={day}
            />
          ))}
        </TooltipProvider>
      </div>
    </section>
  );
}

function Key({ look, children }: { look: string; children: string }) {
  return (
    <li className="inline-flex items-center gap-1.5">
      <span className={cn("h-3", look)} /> {children}
    </li>
  );
}

function Cell({
  children,
  tone,
}: {
  children: ReactNode;
  tone?: string | undefined;
}) {
  return (
    <div
      className={cn("hidden text-right tabular-nums @min-[60rem]:block", tone)}
    >
      {children}
    </div>
  );
}

/** 00:00, 06:00, 12:00 and 18:00 on the owner's clock, except where one would run into an end of the bar. */
function Axis({ day }: { day: Day }) {
  const { from, to, timeZone } = day;
  const quarters = Array.from(
    { length: (to.getTime() - from.getTime()) / QUARTER_MS },
    (_, index) =>
      new Date((Math.ceil(from.getTime() / QUARTER_MS) + index) * QUARTER_MS),
  );
  const marks = quarters
    .map((at) => ({ at, text: timeOf(at, timeZone), place: placeOf(at, day) }))
    .filter(
      ({ text, place }) =>
        /^(00|06|12|18):00$/.test(text) && place > 6 && place < 84,
    );
  return (
    <div className="relative h-4 font-mono">
      {marks.map(({ at, text, place }) => (
        <span
          key={at.getTime()}
          className="absolute -translate-x-1/2"
          style={{ left: `${String(place)}%` }}
        >
          {text}
        </span>
      ))}
      <span className="absolute right-0">now</span>
    </div>
  );
}

/** How far along the bar a moment is, in percent. */
function placeOf(at: Date, { from, to }: Pick<Day, "from" | "to">) {
  const [start, end] = [from.getTime(), to.getTime()];
  const place = ((at.getTime() - start) / (end - start)) * 100;
  return Math.min(100, Math.max(0, place));
}

/** The same word as in the rows above the table. */
function statusOf({ id, state, isRateLimited }: App, home: Home): Status {
  if (state === "paused_by_owner") return "Paused by you";
  const [resumed] = home.happeningNow.flatMap((row) =>
    row.app.id === id && row.kind !== "failing" ? [row.status] : [],
  );
  const kinds = [...home.needsYou, ...home.happeningNow]
    .filter(({ app }) => app.id === id)
    .map(({ kind }) => kind);
  if (state === "failing")
    return kinds.includes("stopped") && !kinds.includes("failing")
      ? "Stopped trying"
      : isRateLimited
        ? "Rate limited"
        : "Failing";
  return resumed ?? "Working";
}

function AppRows({ app, status, day }: { app: App; status: Status; day: Day }) {
  const pausesOver = app.ownerPauses.filter(({ endedAt }) => endedAt);
  const hasSince = status !== "Sending again";
  return (
    <div className="border-b last:border-b-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 bg-muted/40 px-3 py-2">
        <span className="flex max-w-full min-w-0 items-center gap-3">
          <StatusDot status={status} />
          <Link
            href={`/apps/${app.id}`}
            prefetch={false}
            title={app.name}
            className="truncate font-semibold hover:underline"
          >
            {app.name}
          </Link>
        </span>
        <span className="text-muted-foreground">
          {status}
          {status === "Stopped trying" && `, ${failingWord(app.isRateLimited)}`}
          {hasSince && app.since && ` since ${clock(app.since, day.timeZone)}`}
          {status === "Working" &&
            !app.since &&
            !app.hasFailedTry &&
            !app.hasStuck &&
            ". No failed delivery in the last 24 hours"}
        </span>
        {app.kind === "test_app" && (
          <span className="text-xs text-muted-foreground">Test app</span>
        )}
        <span
          title={app.url}
          className="max-w-full min-w-0 truncate font-mono text-xs text-muted-foreground @min-[60rem]:ml-auto"
        >
          {app.url}
        </span>
      </div>
      {app.failures.length > 0 && (
        <ul className="grid grid-cols-2 gap-1.5 px-3 pt-2 text-xs @min-[60rem]:flex @min-[60rem]:flex-wrap">
          {app.failures.map((failure) => (
            <li key={failure.outageId}>
              <FailureLabel
                failure={failure}
                isRateLimited={app.isRateLimited}
                day={day}
              />
            </li>
          ))}
        </ul>
      )}
      {/* A phone has no pointer to hover the parts with, and their click opens the events. */}
      {pausesOver.map((part) => (
        <p
          key={part.startedAt.getTime()}
          className="px-3 pt-2 text-xs text-muted-foreground @min-[60rem]:hidden"
        >
          Paused by you {timesOf(part, day)}
        </p>
      ))}
      {app.rows.map((row) => (
        <SenderRow key={row.sender.id} app={app} row={row} day={day} />
      ))}
      {app.rows.length === 0 && (
        <p className="px-3 py-2 text-muted-foreground">
          No sender is ticked for this app, so it gets no events.
        </p>
      )}
    </div>
  );
}

/** The words of an amber mark, for all rows of its app. */
function FailureLabel({
  failure,
  isRateLimited,
  day,
}: {
  failure: Failure;
  isRateLimited: boolean;
  day: Day;
}) {
  const { outageId, endedAt, waited, delivered, waiting, stuck, stillStuck } =
    failure;
  return (
    <Link
      href={homeHref({ outage: outageId })}
      prefetch={false}
      scroll={false}
      className="block h-full rounded-md border px-2 py-1 hover:bg-muted/60"
    >
      <span className="block font-mono @min-[60rem]:mr-1 @min-[60rem]:inline">
        {timesOf(failure, day)}
      </span>{" "}
      <span className="text-muted-foreground">
        {count(waited)} waited
        {!endedAt && `, still ${failingWord(isRateLimited)}`}
        {endedAt &&
          waiting === 0 &&
          stuck === 0 &&
          (delivered === waited
            ? ", all delivered"
            : `, ${count(delivered)} delivered`)}
        {endedAt && waiting > 0 && (
          <>
            , <span className="text-warn">{count(waiting)} waiting</span>
          </>
        )}
        {endedAt && stuck > 0 && (
          <>
            ,{" "}
            <span
              className={cn(stillStuck > 0 && "font-semibold text-trouble")}
            >
              {count(stuck)} stuck
            </span>
          </>
        )}
      </span>
    </Link>
  );
}

function SenderRow({ app, row, day }: { app: App; row: Row; day: Day }) {
  const { sender, parts, arrived, delivered, waiting, stuck, lastReply } = row;
  const href = eventsHref({ app: app.id, sender: sender.id });
  const reply = lastReply && (
    <>
      <span className="truncate">{replyInWords(lastReply)}</span>
      <span className="shrink-0">
        , {clock(lastReply.finishedAt, day.timeZone)}
      </span>
    </>
  );
  return (
    <div className={cn(ROW, "relative gap-y-1.5 py-2 hover:bg-muted/30")}>
      <div className="flex min-w-0 items-center gap-1">
        <Link
          href={href}
          prefetch={false}
          className="truncate after:absolute after:inset-0"
        >
          {sender.name}
        </Link>
        <Arrow className="@min-[60rem]:hidden" />
      </div>
      {/* Each piece is as wide as its time. The least widths keep a short mark visible and apart from the next one.
      What a mark gets more than its time comes from the green after it, so the other marks stay at their own times. */}
      <div className="pointer-events-none relative flex h-5 overflow-hidden rounded-sm">
        {cutBar(parts, day).map((group, index) => (
          <div
            key={index}
            className="group/run flex basis-0"
            style={{ flexGrow: group.reduce((sum, { ms }) => sum + ms, 0) }}
          >
            {group.map(({ ms, part }, index) =>
              part ? (
                <Mark
                  key={index}
                  part={part}
                  ms={ms}
                  day={day}
                  rowHref={href}
                />
              ) : (
                <div
                  key={index}
                  className="min-w-px basis-0 bg-track group-last/run:min-w-0"
                  style={{ flexGrow: ms }}
                />
              ),
            )}
          </div>
        ))}
      </div>
      <Cell>{count(arrived)}</Cell>
      <Cell>{count(delivered)}</Cell>
      <Cell
        tone={waiting > 0 ? "font-medium text-warn" : "text-muted-foreground"}
      >
        {count(waiting)}
      </Cell>
      <Cell
        tone={
          stuck > 0 ? "font-semibold text-trouble" : "text-muted-foreground"
        }
      >
        {count(stuck)}
      </Cell>
      <div className="hidden items-center gap-1 text-xs text-muted-foreground @min-[60rem]:flex">
        <span className="flex min-w-0">{reply}</span>
        <Arrow />
      </div>
      <div className="min-w-0 text-xs text-muted-foreground @min-[60rem]:hidden">
        <p>
          {count(arrived)} arrived, {count(delivered)} delivered,{" "}
          <span className={cn(waiting > 0 && "font-medium text-warn")}>
            {count(waiting)} waiting
          </span>
          ,{" "}
          <span className={cn(stuck > 0 && "font-semibold text-trouble")}>
            {count(stuck)} stuck
          </span>
        </p>
        {parts.map(
          (part) =>
            (part.kind === "not_set_up" || part.kind === "off") && (
              <p key={part.startedAt.getTime()}>
                {MARKS[part.kind].title}{" "}
                {part.kind === "off"
                  ? timesOf(part, day)
                  : `until ${clock(part.endedAt, day.timeZone)}`}
              </p>
            ),
        )}
        {reply && (
          <p className="flex">
            <span className="shrink-0 whitespace-pre">Last reply: </span>
            {reply}
          </p>
        )}
      </div>
    </div>
  );
}

const count = (number: number) => number.toLocaleString("en-IN");

function Arrow({ className }: { className?: string }) {
  return (
    <ChevronRight
      aria-hidden
      className={cn(
        "ml-auto size-4 shrink-0 text-muted-foreground/60",
        className,
      )}
    />
  );
}

const timesOf = (
  { startedAt, endedAt }: Pick<Part, "startedAt" | "endedAt">,
  { timeZone }: Day,
) =>
  endedAt
    ? fromTo(startedAt, endedAt, timeZone)
    : `${clock(startedAt, timeZone)} to now`;

const MARKS = {
  failing: {
    title: "Every delivery failed",
    look: "bg-warn hover:brightness-110",
  },
  paused_by_owner: { title: "Paused by you", look: HATCHED },
  not_set_up: { title: "Not set up yet", look: BLANK },
  off: { title: "Sender off", look: BLANK },
};

/** A stretch of the bar that was not delivering. */
function Mark({
  part,
  ms,
  day,
  rowHref,
}: {
  part: Part;
  ms: number;
  day: Day;
  rowHref: string;
}) {
  const { startedAt, endedAt } = part;
  const isFailure = part.kind === "failing";
  const { title, look } = MARKS[part.kind];
  const times =
    part.kind === "not_set_up"
      ? `until ${clock(part.endedAt, day.timeZone)}`
      : `${timesOf(part, day)}, ${howLong((endedAt ?? day.to).getTime() - startedAt.getTime())}`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Link
            href={isFailure ? homeHref({ outage: part.outageId }) : rowHref}
            prefetch={false}
            // Only the panel of an outage opens on this page.
            scroll={!isFailure}
            aria-label={`${title}, ${times}`}
            className={cn(
              "pointer-events-auto relative min-w-[2px] basis-0 before:absolute before:-inset-x-px before:inset-y-0 max-sm:min-w-[1.5px]",
              look,
            )}
            style={{ flexGrow: ms }}
          />
        }
      />
      <TooltipContent className="flex-col items-start gap-0.5">
        <span className="font-medium">{title}</span>
        <span>{times}</span>
      </TooltipContent>
    </Tooltip>
  );
}
