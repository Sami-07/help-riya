"use client";

import type { DeliveryState } from "database/client";
import type { Selection } from "database/resend";
import { cn } from "cn";
import { useEffect, useRef, useState } from "react";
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
import {
  countRows,
  isTicked,
  resendTo,
  setTick,
  type Counted,
  type Ticks,
} from "@/lib/ticks";
import { CannotResend } from "./cannot-resend";
import { WaitingLink } from "./waiting-link";
import { ResendSelected } from "./resend-selected";
import { StateWord } from "./state-word";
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
    Record<
      string,
      {
        appId: string;
        state: DeliveryState;
        isSendingAgain: boolean;
        isRouteOn: boolean;
      }
    >
  >;
};

const EVERY_APP = "every app";
const NONE: Ticks<Row> = { isAll: false, rows: [] };

/** On a phone each row stacks: the status words, then the event, then its facts. */
export function EventList({
  rows,
  total,
  apps,
  filters,
  openId,
  emptyText,
}: {
  rows: Row[];
  total: number;
  apps: { id: string; name: string }[];
  filters: Selection["filters"];
  openId: string | undefined;
  emptyText: string;
}) {
  const [saved, setTicks] = useState<Ticks<Row>>(NONE);
  const [target, setTarget] = useState(filters.appId ?? apps[0]?.id ?? "");
  // The answer for these ticks. The browser does not have all the events of "Select all", so the database counts them.
  const [answer, setAnswer] = useState<{
    of: Ticks<Row>;
    counted?: Counted;
    problem?: string;
  }>();
  const latest = useRef(saved);
  // Again at every re-read of the list, which makes new rows.
  useEffect(() => {
    latest.current = saved;
    if (!saved.isAll) return;
    const show = (now: { counted?: Counted; problem?: string }) => {
      if (latest.current !== saved) return;
      setAnswer((last) =>
        now.problem && last?.of === saved && last.counted
          ? last
          : { of: saved, ...now },
      );
    };
    countTicked({ filters, exceptIds: saved.rows.map(({ id }) => id) })
      .then((now) => {
        show(typeof now === "string" ? { problem: now } : { counted: now });
      })
      .catch(() => {
        show({ problem: "The events could not be counted. We try again." });
      });
  }, [saved, rows, filters]);
  // The rows as they are now. One that is off the screen stays as it was when she ticked it.
  const now = new Map(rows.map((row) => [row.id, row]));
  const ticks = {
    ...saved,
    rows: saved.rows.map((row) => now.get(row.id) ?? row),
  };
  const { isAll } = ticks;
  const isAnswered = !isAll || answer?.of === saved;
  const problem = isAll && isAnswered ? answer?.problem : undefined;
  const counted = isAll
    ? answer?.counted
    : countRows(ticks.rows, filters.state);
  const number = counted?.ticked ?? total;
  const toAppId = target === EVERY_APP ? undefined : target;
  const resend =
    isAnswered && counted
      ? resendTo(counted, apps, toAppId, filters.state)
      : null;
  const ids = ticks.rows.map(({ id }) => id);
  const targets = [
    ...apps.map(({ id, name }) => ({ value: id, label: `to ${name}` })),
    ...(apps.length > 1 && !filters.appId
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
                  className="max-w-56 min-w-0 max-md:max-w-32"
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
        {/* Always here, so the question stays open when a re-read takes the ticked events off the list. */}
        <ResendSelected
          number={resend?.number ?? 0}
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
        {number > 0 && resend?.whyNone && (
          <CannotResend size="sm">{resend.whyNone}</CannotResend>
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
              {apps.map((app) => (
                <TableHead
                  key={app.id}
                  className="h-9 max-w-40 truncate text-muted-foreground"
                  title={app.name}
                >
                  → {app.name}
                </TableHead>
              ))}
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
                className="max-md:grid max-md:grid-cols-[2.25rem_minmax(0,1fr)] max-md:py-2"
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
                <TableCell className="max-w-40 truncate py-1.5 max-md:order-4 max-md:col-start-2 max-md:max-w-none max-md:py-0.5 max-md:text-xs max-md:text-muted-foreground">
                  {row.sender}
                  {row.type && (
                    <span className="font-mono md:hidden"> {row.type}</span>
                  )}
                </TableCell>
                <TableCell className="max-w-96 py-1.5 max-md:order-2 max-md:col-start-2 max-md:max-w-none max-md:py-0.5">
                  <WaitingLink
                    href={row.href}
                    scroll={false}
                    className="flex items-center gap-1.5 hover:underline"
                  >
                    <span className="truncate max-md:break-words max-md:whitespace-normal">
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
                <TableCell className="max-w-56 truncate py-1.5 text-muted-foreground max-md:order-5 max-md:col-start-2 max-md:max-w-none max-md:py-0.5 max-md:text-xs">
                  {row.customer}
                </TableCell>
                {apps.map((app) => {
                  const delivery = row.deliveries[app.id];
                  return (
                    <TableCell
                      key={app.id}
                      className={cn(
                        "py-1.5 text-xs max-md:order-1 max-md:col-start-2 max-md:flex max-md:items-center max-md:gap-2 max-md:py-0.5",
                        !delivery && "max-md:hidden",
                      )}
                    >
                      {delivery ? (
                        <StateWord
                          state={delivery.state}
                          isSendingAgain={delivery.isSendingAgain}
                        />
                      ) : (
                        <span className="text-muted-foreground">
                          not sent here
                        </span>
                      )}
                      <span className="min-w-0 truncate text-muted-foreground md:hidden">
                        → {app.name}
                      </span>
                    </TableCell>
                  );
                })}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
