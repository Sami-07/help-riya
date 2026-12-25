"use client";

import { unstable_rethrow } from "next/navigation";
import { useState, useTransition } from "react";
import { setUpTest } from "@/lib/actions";
import { WorkingButton } from "./working-button";

export function SetUpTestButton() {
  const [isWorking, startWork] = useTransition();
  const [hasFailed, setHasFailed] = useState(false);
  return (
    <div className="grid gap-2">
      <WorkingButton
        size="lg"
        isWorking={isWorking}
        workingText="Setting up"
        onClick={() => {
          setHasFailed(false);
          startWork(async () => {
            try {
              await setUpTest();
            } catch (error) {
              unstable_rethrow(error);
              setHasFailed(true);
            }
          });
        }}
      >
        Set up a test
      </WorkingButton>
      {hasFailed && (
        <p role="alert" className="text-sm text-trouble">
          No answer came back. Press it again: it never adds a second set.
        </p>
      )}
    </div>
  );
}
