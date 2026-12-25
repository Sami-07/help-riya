"use client";

import { cn } from "cn";
import Link, { useLinkStatus } from "next/link";
import { useEffect, useState, type ComponentProps } from "react";
import { useHoldReading } from "@/components/keep-reading";
import { Spinner } from "@/components/ui/spinner";

/** A link that shows the spinner and refuses a second press while the page it leads to is on its way. */
export function WaitingLink({
  className,
  children,
  ...props
}: ComponentProps<typeof Link>) {
  const [isWaiting, setIsWaiting] = useState(false);
  return (
    <Link
      prefetch={false}
      {...props}
      aria-disabled={isWaiting || undefined}
      onNavigate={(event) => {
        if (isWaiting) event.preventDefault();
      }}
      className={cn(className, isWaiting && "pointer-events-none opacity-50")}
    >
      {children}
      <LinkSpinner onChange={setIsWaiting} />
    </Link>
  );
}

function LinkSpinner({ onChange }: { onChange: (isWaiting: boolean) => void }) {
  const { pending } = useLinkStatus();
  useHoldReading(pending);
  useEffect(() => {
    onChange(pending);
  }, [pending, onChange]);
  return pending && <Spinner aria-hidden className="size-3" />;
}
