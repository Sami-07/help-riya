import type { ComponentProps } from "react";
import { Button } from "@/components/ui/button";

/** In place of a button that re-sends: it says why it cannot. */
export const CannotResend = (
  props: Pick<ComponentProps<typeof Button>, "size" | "children">,
) => (
  <Button
    {...props}
    variant="outline"
    disabled
    className="h-auto min-h-6 shrink py-0.5 text-left whitespace-normal text-muted-foreground disabled:opacity-100"
  />
);
