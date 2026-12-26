"use client";

import { numberedName } from "database/free-name";
import { useState } from "react";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { senderKinds } from "@/lib/sender-kinds";
import { NameField } from "./text-field";

/** `taken` has the names of the senders that are there, so that the name it starts with is a free one. */
export function SenderKindAndName({ taken }: { taken: string[] }) {
  const [kind, setKind] = useState("stripe");
  const label = senderKinds.find((one) => one.kind === kind)?.label ?? "";
  return (
    <>
      <RadioGroup
        name="kind"
        value={kind}
        onValueChange={(value: string) => {
          setKind(value);
        }}
        aria-label="Which service"
        className="grid-cols-2 sm:grid-cols-4"
      >
        {senderKinds.map((one) => (
          <Label
            key={one.kind}
            className="rounded-lg border p-3 hover:bg-muted/50 has-data-checked:border-ring has-data-checked:bg-muted"
          >
            <RadioGroupItem value={one.kind} />
            {one.label}
          </Label>
        ))}
      </RadioGroup>
      <NameField
        key={kind}
        defaultValue={kind === "other" ? "" : numberedName(taken, label)}
        placeholder={kind === "other" ? "PayPal" : label}
      />
    </>
  );
}
