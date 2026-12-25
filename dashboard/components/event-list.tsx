"use client";

import type { DeliveryState } from "database/client";
import type { Selection } from "database/resend";
import { cn } from "cn";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { count } from "@/lib/count";
import { numberTicked, setTicks, ticksOnScreen, type Ticks } from "@/lib/ticks";
import { WaitingLink } from "./waiting-link";
import { ResendSelected } from "./resend-selected";
import { StateWord } from "./state-word";

type Row = {
  id: string;
  href: string;
  arrived: string;
  sender: string;
  title: string;
  customer: string;
  type: string | null;
  deliveries: Record<string, { state: DeliveryState; isSendingAgain: boolean }>;
};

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
  const [ticks, saveTicks] = useState<Ticks>([]);
  const shown = rows.map(({ id }) => id);
  const isAll = ticks === "all that match";
  const ticked = ticksOnScreen(ticks, shown);
  const number = numberTicked(ticks, total);
  const areAllTicked = ticked.length === shown.length;
  return (
    <div className="space-y-3">
      <div className="flex min-h-8 flex-wrap items-center gap-3 text-sm">
        {/* Without it the rest fits on one line of a phone, so the list does not move at the first tick. */}
        <span
          className={cn("text-muted-foreground", number > 0 && "max-md:hidden")}
        >
          {count(total, "event")}
        </span>
        {!isAll && total > ticked.length && (
          <Button
            variant="link"
            size="xs"
            className={cn("px-0", !areAllTicked && "md:hidden")}
            onClick={() => {
              saveTicks("all that match");
            }}
          >
            Select all {total.toLocaleString("en-IN")}
          </Button>
        )}
        {number > 0 && (
          <span className="font-medium">
            {number.toLocaleString("en-IN")} selected
          </span>
        )}
        {/* Always here, so the question stays open when a re-read takes the ticked events off the list. */}
        <ResendSelected
          number={number}
          selection={{ filters, eventIds: isAll ? undefined : ticks }}
          onSent={() => {
            saveTicks([]);
          }}
        />
        {number > 0 && (
          <Button
            variant="link"
            size="xs"
            className="px-0"
            onClick={() => {
              saveTicks([]);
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
                  aria-label="Select every event shown"
                  checked={areAllTicked}
                  onCheckedChange={(isTicked) => {
                    saveTicks(setTicks(ticks, shown, shown, isTicked));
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
                  openId === row.id || ticked.includes(row.id)
                    ? "selected"
                    : undefined
                }
                className="max-md:grid max-md:grid-cols-[2.25rem_minmax(0,1fr)] max-md:py-2"
              >
                <TableCell className="py-1.5 pl-3 max-md:row-start-1">
                  <Checkbox
                    aria-label={`Select ${row.title}, ${row.arrived}`}
                    checked={ticked.includes(row.id)}
                    onCheckedChange={(isTicked) => {
                      saveTicks(setTicks(ticks, shown, [row.id], isTicked));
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
                        className="min-w-0 shrink-[1000] truncate font-mono text-xs text-muted-foreground max-md:hidden"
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
                        <span
                          className="text-muted-foreground"
                          title={`This event does not go to ${app.name}`}
                        >
                          –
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
