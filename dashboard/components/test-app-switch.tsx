"use client";

import type { TestAppSwitch as Position } from "database/client";
import { rules } from "database/rules";
import {
  DEFAULT_TEST_APP_WAIT_SECONDS,
  TEST_APP_WAITS_SECONDS,
} from "database/test-app";
import { unstable_rethrow } from "next/navigation";
import { useOptimistic, useState, useTransition } from "react";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Spinner } from "@/components/ui/spinner";
import { setTestAppSwitch, setTestAppWait } from "@/lib/actions";
import { count } from "@/lib/time";
import { WaitPicker } from "./wait-picker";

const positions: { position: Position; label: string; what: string }[] = [
  {
    position: "working",
    label: "Working",
    what: "Answers \u201cOK\u201d straight away. Delivered.",
  },
  {
    position: "slow",
    label: "Slow",
    what: `Answers \u201cOK\u201d after ${String(rules.testAppSlowSeconds)} seconds. Still delivered.`,
  },
  {
    position: "too_slow",
    label: "Too slow",
    what: `Answers after ${String(rules.testAppTooSlowSeconds)} seconds. We stop waiting at ${String(rules.replyWaitSeconds)} seconds and try again later.`,
  },
  {
    position: "failing",
    label: "Failing",
    what: "Answers with an error straight away. We try again later.",
  },
  {
    position: "rate_limited",
    label: "Rate limited",
    what: "Answers straight away that it gets too many requests. We try again when it asks us to.",
  },
];

export function TestAppSwitch({
  appId,
  position,
  waitSeconds,
}: {
  appId: string;
  position: Position;
  waitSeconds: number | null;
}) {
  const [shown, setShown] = useOptimistic(position);
  const [isWorking, startChange] = useTransition();
  const [hasFailed, setHasFailed] = useState(false);
  return (
    <div className="space-y-2">
      <RadioGroup
        value={shown}
        // Not `disabled`: that would take the focus away from someone who uses the keyboard.
        readOnly={isWorking}
        onValueChange={(chosen: Position) => {
          setHasFailed(false);
          startChange(async () => {
            setShown(chosen);
            try {
              await setTestAppSwitch(appId, chosen);
            } catch (error) {
              unstable_rethrow(error);
              setHasFailed(true);
            }
          });
        }}
        aria-label="Switch"
      >
        {positions.map(({ position: one, label, what }) => (
          <Label
            key={one}
            className="items-start rounded-lg border p-3 hover:bg-muted/50 has-data-checked:border-ring has-data-checked:bg-muted"
          >
            <RadioGroupItem value={one} />
            <span className="space-y-1.5">
              <span className="flex items-center gap-2">
                {label}
                {isWorking && one === shown && <Spinner className="size-3.5" />}
              </span>
              <span className="block leading-snug font-normal text-muted-foreground">
                {what}
              </span>
            </span>
          </Label>
        ))}
      </RadioGroup>
      {shown === "rate_limited" && (
        <div className="text-sm">
          <WaitPicker
            legend="The test app tells us to wait this long before we try again."
            value={waitSeconds ?? DEFAULT_TEST_APP_WAIT_SECONDS}
            choices={TEST_APP_WAITS_SECONDS.map((seconds) => ({
              value: seconds,
              label:
                seconds < 120
                  ? count(seconds, "second")
                  : count(seconds / 60, "minute"),
            }))}
            action={setTestAppWait.bind(null, appId)}
          />
        </div>
      )}
      {hasFailed && (
        <p role="alert" className="text-sm text-trouble">
          No answer came back, so the switch may not have changed. Try again.
        </p>
      )}
    </div>
  );
}
