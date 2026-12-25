import type { ComponentProps } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";

/** While it works it shows the spinner and cannot be pressed again. */
export function WorkingButton({
  isWorking,
  workingText,
  disabled,
  children,
  ...props
}: ComponentProps<typeof Button> & {
  isWorking: boolean;
  workingText: string;
}) {
  return (
    <Button {...props} disabled={disabled || isWorking}>
      {isWorking && <Spinner aria-hidden />}
      {isWorking ? workingText : children}
    </Button>
  );
}
