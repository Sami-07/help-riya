import type { ComponentProps } from "react";
import type { resendTo } from "@/lib/ticks";
import { CannotResend } from "./cannot-resend";
import { ResendSelected } from "./resend-selected";

/** The button for the ticked events, or why none of them can be re-sent. It has no number while they are counted. */
export function ResendTicked({
  resend,
  ...props
}: { resend: ReturnType<typeof resendTo> | null } & Omit<
  ComponentProps<typeof ResendSelected>,
  "number"
>) {
  return (
    <>
      {/* Always here, so the question stays open when a re-read takes the ticked events off the list. */}
      <ResendSelected number={resend?.number ?? 0} {...props} />
      {resend?.whyNone && (
        <CannotResend size="sm">{resend.whyNone}</CannotResend>
      )}
    </>
  );
}
