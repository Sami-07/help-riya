"use client";

import { useState } from "react";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { NameField, UrlField } from "./text-field";

const kinds = [
  { kind: "own_url", label: "Your own URL" },
  { kind: "test_app", label: "Test app" },
];

export function AppKindNameAndUrl() {
  const [kind, setKind] = useState("own_url");
  const isTestApp = kind === "test_app";
  return (
    <>
      <div className="space-y-2">
        <RadioGroup
          name="kind"
          value={kind}
          onValueChange={(value: string) => {
            setKind(value);
          }}
          aria-label="Which kind of app"
          className="grid-cols-2"
        >
          {kinds.map((one) => (
            <Label
              key={one.kind}
              className="rounded-lg border p-3 hover:bg-muted/50 has-data-checked:border-ring has-data-checked:bg-muted"
            >
              <RadioGroupItem value={one.kind} />
              {one.label}
            </Label>
          ))}
        </RadioGroup>
        <p className="text-sm text-muted-foreground">
          {isTestApp
            ? "We host it, and you choose how it answers. For trying Catchup without a server."
            : "For a server you already run."}
        </p>
      </div>
      <NameField placeholder={isTestApp ? "Test app 1" : "Orders app"} />
      {!isTestApp && <UrlField />}
    </>
  );
}
