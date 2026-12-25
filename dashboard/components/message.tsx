import type { ReactNode } from "react";

/** What stands in the place of the list when there is none to show. */
export const Message = ({ children }: { children: ReactNode }) => (
  <p className="rounded-lg border px-4 py-10 text-center text-sm break-words text-muted-foreground">
    {children}
  </p>
);
