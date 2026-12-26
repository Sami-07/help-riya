"use client";

import { unstable_rethrow } from "next/navigation";
import { useOptimistic, useState, useTransition, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";

/** A press is saved at once. */
export function WaitPicker({
  legend,
  value,
  choices,
  unit,
  action,
}: {
  legend: ReactNode;
  value: number;
  /** `name` is for a screen reader, when the label alone does not say it. */
  choices: { value: number; label: string; name?: string }[];
  unit?: string;
  action: (value: number) => Promise<void>;
}) {
  const [shown, setShown] = useOptimistic(value);
  const [isWorking, startChange] = useTransition();
  const [hasFailed, setHasFailed] = useState(false);
  return (
    <fieldset>
      <legend className="mb-1.5">{legend}</legend>
      <div className="inline-flex gap-0.5 rounded-lg border p-0.5">
        {choices.map(({ value: choice, label, name }) => (
          <Button
            key={choice}
            size="sm"
            variant={choice === shown ? "default" : "ghost"}
            aria-label={name}
            aria-pressed={choice === shown}
            className="tabular-nums"
            onClick={() => {
              if (isWorking || choice === shown) return;
              setHasFailed(false);
              startChange(async () => {
                setShown(choice);
                try {
                  await action(choice);
                } catch (error) {
                  unstable_rethrow(error);
                  setHasFailed(true);
                }
              });
            }}
          >
            {label}
          </Button>
        ))}
        {(unit ?? isWorking) && (
          <span className="flex items-center gap-1.5 self-center px-2 text-muted-foreground">
            {unit}
            {isWorking && <Spinner className="size-3.5" />}
          </span>
        )}
      </div>
      {hasFailed && (
        <p role="alert" className="mt-1.5 text-trouble">
          No answer came back, so the wait may not have changed. Try again.
        </p>
      )}
    </fieldset>
  );
}
