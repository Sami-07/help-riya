"use client";

import { unstable_rethrow } from "next/navigation";
import { useOptimistic, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { changeWait } from "@/lib/actions";
import { count } from "@/lib/time";

/** How long the app may fail before the owner gets a message. A press is saved at once. */
export function WaitPicker({
  appId,
  minutes,
  choices,
}: {
  appId: string;
  minutes: number;
  choices: number[];
}) {
  const [shown, setShown] = useOptimistic(minutes);
  const [isWorking, startChange] = useTransition();
  const [hasFailed, setHasFailed] = useState(false);
  return (
    <fieldset>
      <legend className="mb-1.5">
        Message me after the app has been failing for
      </legend>
      <div className="inline-flex gap-0.5 rounded-lg border p-0.5">
        {choices.map((choice) => (
          <Button
            key={choice}
            size="sm"
            variant={choice === shown ? "default" : "ghost"}
            aria-label={count(choice, "minute")}
            aria-pressed={choice === shown}
            className="tabular-nums"
            onClick={() => {
              if (isWorking || choice === shown) return;
              setHasFailed(false);
              startChange(async () => {
                setShown(choice);
                try {
                  await changeWait(appId, choice);
                } catch (error) {
                  unstable_rethrow(error);
                  setHasFailed(true);
                }
              });
            }}
          >
            {choice}
          </Button>
        ))}
        <span className="flex items-center gap-1.5 self-center px-2 text-muted-foreground">
          minutes
          {isWorking && <Spinner className="size-3.5" />}
        </span>
      </div>
      {hasFailed && (
        <p role="alert" className="mt-1.5 text-trouble">
          No answer came back, so the wait may not have changed. Try again.
        </p>
      )}
    </fieldset>
  );
}
