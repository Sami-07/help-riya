"use client";

import type { Selection } from "database/resend";
import { cn } from "cn";
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { countTicked } from "@/lib/actions";
import { count } from "@/lib/count";
import { opensRow } from "@/lib/opens-row";
import {
  countRows,
  firstTarget,
  isTicked,
  resendTo,
  setTick,
  type Counted,
  type Ticks,
} from "@/lib/ticks";
import { AppCells, AppHeads, type Delivery } from "./app-cells";
import { WaitingLink } from "./waiting-link";
import { ResendTicked } from "./resend-ticked";
import { WorkingButton } from "./working-button";

type Row = {
  id: string;
  href: string;
  arrived: string;
  sender: string;
  title: string;
  customer: string;
  type: string | null;
  deliveries: Partial<
    Record<string, Delivery & { appId: string; isRouteOn: boolean }>
  >;
};

const EVERY_APP = "every app";
const NONE: Ticks<Row> = { isAll: false, rows: [] };

/** Presses the row's link. One stretched over the row would lie over the whole table in Safari before its 2026 fix. */
function openRow(click: MouseEvent<HTMLElement>) {
  const { target, currentTarget, ctrlKey, metaKey, shiftKey } = click;
  const isOnControl =
    target instanceof Element &&
    target.closest("a, button, input, [role=checkbox]") !== null;
  const hasMarkedText = getSelection()?.isCollapsed === false;
  if (opensRow({ isOnControl, hasMarkedText, ctrlKey, metaKey, shiftKey }))
    currentTarget.querySelector("a")?.click();
}

/** On a phone each row stacks: the status words, then the event, then its facts. */
export function EventList({
  rows,
  total,
  apps,
  filters,
  outageAppId,
  openId,
  emptyText,
}: {
  rows: Row[];
  total: number;
  apps: { id: string; name: string }[];
  filters: Selection["filters"];
  /** The app of the outage that the list is filtered by. */
  outageAppId: string | undefined;
  openId: string | undefined;
  emptyText: string;
}) {
  const [saved, setTicks] = useState<Ticks<Row>>(NONE);
  const [target, setTarget] = useState(firstTarget(filters, outageAppId, apps));
  const now = new Map(rows.map((row) => [row.id, row]));
  // The browser does not have all the events of "Select all", nor the newest state of one that left the screen.
  const isCountedThere =
    saved.isAll || saved.rows.some(({ id }) => !now.has(id));
  // The answer of the database for these ticks.
  const [answer, setAnswer] = useState<{
    of: Ticks<Row>;
    counted?: Counted;
    problem?: string;
  }>();
  const latest = useRef(saved);
  // Again at every re-read of the list, which makes new rows.
  useEffect(() => {
    latest.current = saved;
    if (!isCountedThere) return;
    const show = (now: { counted?: Counted; problem?: string }) => {
      if (latest.current !== saved) return;
      setAnswer((last) =>
        now.problem && last?.of === saved && last.counted
          ? last
          : { of: saved, ...now },
      );
    };
    const ids = saved.rows.map(({ id }) => id);
    countTicked({
      filters,
      ...(saved.isAll ? { exceptIds: ids } : { eventIds: ids }),
    })
      .then((now) => {
        show(typeof now === "string" ? { problem: now } : { counted: now });
      })
      .catch(() => {
        show({ problem: "The events could not be counted. We try again." });
      });
  }, [saved, isCountedThere, rows, filters]);
  const ticks = {
    ...saved,
    rows: saved.rows.map((row) => now.get(row.id) ?? row),
  };
  const { isAll } = ticks;
  const isAnswered = !isCountedThere || answer?.of === saved;
  const problem = isCountedThere && isAnswered ? answer?.problem : undefined;
  const counted = isCountedThere
    ? answer?.counted
    : countRows(ticks.rows, filters.state);
  const number = isAll ? (counted?.ticked ?? total) : ticks.rows.length;
  const toAppId = target === EVERY_APP ? undefined : target;
  const resend =
    isAnswered && counted
      ? resendTo(counted, apps, toAppId, filters.state)
      : null;
  const ids = ticks.rows.map(({ id }) => id);
  const targets = [
    ...apps.map(({ id, name }) => ({ value: id, label: `to ${name}` })),
    ...(apps.length > 1 && !filters.appId && !filters.outageId
      ? [{ value: EVERY_APP, label: "to every app" }]
      : []),
  ];
  // A new object each time, so that the answer for an earlier "Select all" is not taken for this one.
  const selectAll = () => {
    setTicks({ isAll: true, rows: [] });
    setAnswer(undefined);
  };
  return (
    <div className="space-y-3">
      <div className="flex min-h-8 flex-wrap items-center gap-3 text-sm max-md:gap-2">
        {/* Without it the rest fits on one line of a phone, so the list does not move at the first tick. */}
        <span
          className={cn("text-muted-foreground", number > 0 && "max-md:hidden")}
        >
          {count(total, "event")}
        </span>
        {/* On a phone the list has no head with the checkbox for all. */}
        {number === 0 && total > 0 && (
          <Button
            variant="link"
            size="xs"
            className="px-0 md:hidden"
            onClick={selectAll}
          >
            Select all {total.toLocaleString("en-IN")}
          </Button>
        )}
        {number > 0 && (
          <>
            <span className="font-medium">
              {number.toLocaleString("en-IN")} selected
            </span>
            {apps.length > 0 && (
              <Select
                items={targets}
                value={target}
                onValueChange={(id) => {
                  if (id) setTarget(id);
                }}
              >
                <SelectTrigger
                  size="sm"
                  aria-label="Re-send to"
                  className="max-w-56 min-w-0 max-md:max-w-40"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {targets.map(({ value, label }) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </>
        )}
        <ResendTicked
          resend={number > 0 ? resend : null}
          ticked={number}
          selection={{
            filters,
            ...(isAll ? { exceptIds: ids } : { eventIds: ids }),
            ...(toAppId && { toAppId }),
          }}
          onSent={() => {
            setTicks(NONE);
          }}
        />
        {number > 0 && !isAnswered && (
          <WorkingButton size="sm" isWorking workingText="Counting" />
        )}
        {number > 0 && problem && (
          <span role="alert" className="text-trouble">
            {problem}
          </span>
        )}
        {number > 0 && (
          <Button
            variant="link"
            size="xs"
            className="px-0"
            onClick={() => {
              setTicks(NONE);
            }}
          >
            Clear
          </Button>
        )}
      </div>
      {rows.length === 0 && (
        <p className="rounded-lg border px-4 py-10 text-center text-sm break-words text-muted-foreground">
          {emptyText}
        </p>
      )}
      <div className="rounded-lg border" hidden={rows.length === 0}>
        <Table>
          <TableHeader className="bg-muted/40 text-xs max-md:hidden">
            <TableRow className="hover:bg-transparent">
              <TableHead className="h-9 w-8 pl-3">
                <Checkbox
                  aria-label={`Select all ${total.toLocaleString("en-IN")}`}
                  checked={number > 0 && number === total}
                  onCheckedChange={(isOn) => {
                    if (isOn) selectAll();
                    else setTicks(NONE);
                  }}
                />
              </TableHead>
              {["Arrived", "Sender", "Event", "Customer"].map((name) => (
                <TableHead key={name} className="h-9 text-muted-foreground">
                  {name}
                </TableHead>
              ))}
              <AppHeads apps={apps} />
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow
                key={row.id}
                data-state={
                  openId === row.id || isTicked(ticks, row.id)
                    ? "selected"
                    : undefined
                }
                onClick={openRow}
                className="cursor-pointer max-md:grid max-md:grid-cols-[2.25rem_minmax(0,1fr)] max-md:py-2"
              >
                <TableCell className="py-1.5 pl-3 max-md:row-start-1">
                  <Checkbox
                    aria-label={`Select ${row.title}, ${row.arrived}`}
                    checked={isTicked(ticks, row.id)}
                    onCheckedChange={(isOn) => {
                      setTicks(setTick(ticks, row, isOn));
                    }}
                  />
                </TableCell>
                <TableCell className="py-1.5 font-mono text-xs text-muted-foreground max-md:order-3 max-md:col-start-2 max-md:py-0.5">
                  {row.arrived}
                </TableCell>
                <TableCell
                  title={row.sender}
                  className="max-w-36 truncate py-1.5 max-md:order-4 max-md:col-start-2 max-md:max-w-none max-md:py-0.5 max-md:text-xs max-md:text-muted-foreground"
                >
                  {row.sender}
                  {row.type && (
                    <span className="font-mono md:hidden"> {row.type}</span>
                  )}
                </TableCell>
                <TableCell className="py-1.5 md:w-2/5 md:max-w-0 md:min-w-32 max-md:order-2 max-md:col-start-2 max-md:max-w-none max-md:py-0.5">
                  <WaitingLink
                    href={row.href}
                    scroll={false}
                    className="flex items-center gap-1.5 hover:underline"
                  >
                    <span
                      title={row.title}
                      className="truncate max-md:break-words max-md:whitespace-normal"
                    >
                      {row.title}
                    </span>
                    {row.type && (
                      <span
                        title={row.type}
                        className="max-w-3/5 shrink-0 truncate font-mono text-xs text-muted-foreground max-md:hidden"
                      >
                        {row.type}
                      </span>
                    )}
                  </WaitingLink>
                </TableCell>
                <TableCell
                  title={row.customer}
                  className="max-w-44 truncate py-1.5 text-muted-foreground max-md:order-5 max-md:col-start-2 max-md:max-w-none max-md:py-0.5 max-md:text-xs"
                >
                  {row.customer}
                </TableCell>
                <AppCells apps={apps} deliveries={row.deliveries} />
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
