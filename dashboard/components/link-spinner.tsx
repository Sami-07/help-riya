"use client";

import { useLinkStatus } from "next/link";
import { useHoldReading } from "@/components/keep-reading";
import { Spinner } from "@/components/ui/spinner";

/** Inside a link, while the page it leads to is on its way. */
export function LinkSpinner() {
  const { pending } = useLinkStatus();
  useHoldReading(pending);
  return pending && <Spinner aria-hidden className="size-3" />;
}
