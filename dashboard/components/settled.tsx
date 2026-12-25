"use client";

import { use, useEffect, useState, type ReactNode } from "react";
import { useHoldReading } from "./keep-reading";

/**
 * Shows what is read for this address. While it is read again, what is there stays and holds nothing else up: an event
 * opens beside a list whose search takes seconds. Another address is waited for, as with every link.
 */
export function Settled({
  address,
  coming,
}: {
  address: string;
  coming: Promise<ReactNode>;
}) {
  const [shown, setShown] = useState({ address, coming });
  if (shown.address !== address) setShown({ address, coming });
  const isWaiting = shown.address === address && shown.coming !== coming;
  useHoldReading(isWaiting);
  useEffect(() => {
    if (!isWaiting) return;
    let isOver = false;
    const show = () => {
      if (!isOver) setShown({ address, coming });
    };
    coming.then(show, show);
    return () => {
      isOver = true;
    };
  }, [address, coming, isWaiting]);
  return use(shown.coming);
}
