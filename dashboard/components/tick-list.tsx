"use client";

import { useState } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";

/** All ticked to start. The form gets the unticked ones, so one added elsewhere in the meantime counts as ticked. */
export function TickList({
  title,
  items,
}: {
  title: string;
  items: { id: string; name: string }[];
}) {
  const [unticked, setUnticked] = useState<string[]>([]);
  if (items.length === 0) return null;
  return (
    <fieldset className="space-y-3">
      <legend className="text-sm font-medium">{title}</legend>
      {items.map(({ id, name }) => (
        <Label key={id} className="font-normal">
          <Checkbox
            checked={!unticked.includes(id)}
            onCheckedChange={(isTicked) => {
              setUnticked((others) =>
                isTicked
                  ? others.filter((other) => other !== id)
                  : [...others, id],
              );
            }}
          />
          <span className="min-w-0 leading-snug break-words">{name}</span>
        </Label>
      ))}
      {unticked.map((id) => (
        <input key={id} type="hidden" name="unticked" value={id} />
      ))}
    </fieldset>
  );
}
