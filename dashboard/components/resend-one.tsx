"use client";

import { useState, useTransition } from "react";
import { resendDeliveries } from "@/lib/actions";
import { WorkingButton } from "./working-button";

export function ResendOne({
  deliveryId,
  isStuck,
}: {
  deliveryId: string;
  isStuck: boolean;
}) {
  const [problem, setProblem] = useState<string>();
  const [isWorking, startWorking] = useTransition();
  return (
    <>
      <WorkingButton
        size="xs"
        variant={isStuck ? "default" : "outline"}
        isWorking={isWorking}
        workingText="Re-sending"
        onClick={() => {
          startWorking(async () => {
            setProblem(undefined);
            try {
              if ((await resendDeliveries([deliveryId])) === 0)
                setProblem(
                  "Not re-sent. It is on its way already, or was just turned off.",
                );
            } catch {
              setProblem(
                "No answer came back, so this may not be re-sent. Look at the history before you press again.",
              );
            }
          });
        }}
      >
        Re-send
      </WorkingButton>
      {problem && (
        <p role="alert" className="basis-full text-trouble">
          {problem}
        </p>
      )}
    </>
  );
}
