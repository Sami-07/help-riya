import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import type { FormState } from "@/lib/sign-in-flows";
import { AuthForm } from "./auth-form";
import { WorkingButton } from "./working-button";

// As long as Clerk's own screen waits: https://clerk.com/docs/guides/development/custom-flows/authentication/email-sms-otp
const SECONDS_BETWEEN_CODES = 30;

export function EmailedCodeForm({
  isLoaded,
  state,
  onCode,
  onNewCode,
  onOtherEmail,
}: {
  isLoaded: boolean;
  state: FormState;
  onCode: (code: string) => Promise<void>;
  onNewCode: () => Promise<void>;
  onOtherEmail: () => void;
}) {
  const { working, codeSentAt } = state;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, []);
  const secondsLeft = Math.min(
    Math.ceil((codeSentAt - now) / 1000) + SECONDS_BETWEEN_CODES,
    SECONDS_BETWEEN_CODES,
  );
  return (
    <div className="space-y-3">
      <AuthForm
        fields={[
          {
            name: "code",
            label: "Code from the email",
            inputMode: "numeric",
            autoComplete: "one-time-code",
            autoFocus: true,
            className: "font-mono",
          },
        ]}
        button="Continue"
        workingText="Checking"
        isLoaded={isLoaded}
        state={state}
        onSubmit={(read) => onCode(read("code"))}
      />
      <WorkingButton
        variant="outline"
        size="lg"
        className="w-full"
        isWorking={working === "new code"}
        workingText="Sending a new code"
        disabled={working !== null || secondsLeft > 0}
        onClick={() => {
          // It never rejects: what goes wrong comes back in `state`.
          void onNewCode();
        }}
      >
        I need a new code{secondsLeft > 0 && ` (${String(secondsLeft)} s)`}
      </WorkingButton>
      <Button
        variant="ghost"
        size="lg"
        className="w-full"
        disabled={working !== null}
        onClick={onOtherEmail}
      >
        Use another email
      </Button>
    </div>
  );
}
