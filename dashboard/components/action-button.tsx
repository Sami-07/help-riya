"use client";

import { unstable_rethrow } from "next/navigation";
import { useState, useTransition, type ComponentProps } from "react";
import { WorkingButton } from "./working-button";

export function ActionButton({
  action,
  isWorking = false,
  ...props
}: Omit<ComponentProps<typeof WorkingButton>, "isWorking" | "onClick"> & {
  action: () => Promise<void>;
  isWorking?: boolean;
}) {
  const [isActing, startAction] = useTransition();
  const [hasFailed, setHasFailed] = useState(false);
  return (
    <>
      <WorkingButton
        size="lg"
        {...props}
        isWorking={isActing || isWorking}
        onClick={() => {
          setHasFailed(false);
          startAction(async () => {
            try {
              await action();
            } catch (error) {
              unstable_rethrow(error);
              setHasFailed(true);
            }
          });
        }}
      />
      {hasFailed && (
        <p role="alert" className="order-last w-full text-sm text-trouble">
          No answer came back, so this may not have worked. Look at the state
          above before you press again.
        </p>
      )}
    </>
  );
}
