"use client";

import { unstable_rethrow } from "next/navigation";
import { startTransition, useActionState, type ReactNode } from "react";
import { WorkingButton } from "./working-button";

export function ActionForm({
  action,
  button,
  workingText,
  children,
}: {
  action: (form: FormData) => Promise<string | undefined>;
  button: string;
  workingText: string;
  children: ReactNode;
}) {
  const [problem, submit, isWorking] = useActionState(
    async (_: string | undefined, form: FormData) => {
      try {
        return await action(form);
      } catch (error) {
        unstable_rethrow(error);
        return "No answer came back, so this may not be saved. Reload the page to see before you try again.";
      }
    },
    undefined,
  );
  return (
    <form
      className="space-y-6"
      // Not the form's `action`: React would then empty the fields when the server finds a problem in one.
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        startTransition(() => {
          submit(form);
        });
      }}
    >
      {children}
      {problem && (
        <p role="alert" className="text-sm text-trouble">
          {problem}
        </p>
      )}
      <WorkingButton
        type="submit"
        size="lg"
        isWorking={isWorking}
        workingText={workingText}
      >
        {button}
      </WorkingButton>
    </form>
  );
}
