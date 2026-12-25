"use client";

import { useState } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";

/** The form gets only what is changed here, so one that is added or changed elsewhere in the meantime stays as it is there. */
export function TickList({
  title,
  items,
}: {
  title: string;
  items: { id: string; name: string; isTicked?: boolean }[];
}) {
  const [changed, setChanged] = useState<string[]>([]);
  if (items.length === 0) return null;
  return (
    <fieldset className="space-y-3">
      <legend className="text-sm font-medium">{title}</legend>
      {items.map(({ id, name, isTicked = true }) => (
        <Label key={id} className="font-normal">
          <Checkbox
            checked={isTicked !== changed.includes(id)}
            onCheckedChange={(isNowTicked) => {
              setChanged((others) =>
                isNowTicked === isTicked
                  ? others.filter((other) => other !== id)
                  : [...others, id],
              );
            }}
          />
          <span className="min-w-0 leading-snug break-words">{name}</span>
        </Label>
      ))}
      {items
        .filter(({ id }) => changed.includes(id))
        .map(({ id, isTicked = true }) => (
          <input
            key={id}
            type="hidden"
            name={isTicked ? "unticked" : "ticked"}
            value={id}
          />
        ))}
    </fieldset>
  );
}
