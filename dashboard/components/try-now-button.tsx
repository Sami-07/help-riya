"use client";

import { useEffect, useState, type ComponentProps } from "react";
import { ActionButton } from "./action-button";

// The app has 10 seconds to answer, and the page reads again every 5.
const GIVE_UP_AFTER_MS = 16_000;

/** It says "Trying" until the page shows a newer reply than the one it showed when the button was pressed. */
export function TryNowButton({
  action,
  isBeingTried,
  lastReplyAt,
  ...props
}: Pick<ComponentProps<typeof ActionButton>, "variant" | "size"> & {
  action: () => Promise<void>;
  isBeingTried: boolean;
  lastReplyAt: string;
}) {
  const [pressedAfter, setPressedAfter] = useState<string>();
  useEffect(() => {
    if (pressedAfter === undefined) return;
    const timer = setTimeout(() => {
      setPressedAfter(undefined);
    }, GIVE_UP_AFTER_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [pressedAfter]);
  return (
    <ActionButton
      {...props}
      isWorking={isBeingTried || pressedAfter === lastReplyAt}
      workingText="Trying"
      action={() => {
        setPressedAfter(lastReplyAt);
        return action();
      }}
    >
      Try now
    </ActionButton>
  );
}
