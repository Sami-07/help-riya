"use client";

import { useState, type ReactNode } from "react";

/** Without children it shows the ones it had before. A page that never had any goes to the error page. */
export function LastGood({ children }: { children?: ReactNode }) {
  const [shown, setShown] = useState(children);
  if (children !== undefined && children !== shown) setShown(children);
  if (shown === undefined) throw new Error("The page could not be read");
  return shown;
}
