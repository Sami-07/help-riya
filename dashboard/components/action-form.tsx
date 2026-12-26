"use client";

import { unstable_rethrow } from "next/navigation";
import {
  createContext,
  startTransition,
  useActionState,
  type ReactNode,
} from "react";
import { WorkingButton } from "./working-button";

/** What is wrong with a form. The name field itself shows what is wrong with the name. */
type Problem = string | { nameProblem: string } | undefined;

export const NameProblem = createContext<string | undefined>(undefined);

export function ActionForm({
  action,
  button,
  workingText,
  children,
}: {
  action: (form: FormData) => Promise<Problem>;
  button: string;
  workingText: string;
  children: ReactNode;
}) {
  const [problem, submit, isWorking] = useActionState(
    async (_: Problem, form: FormData) => {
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
      <NameProblem
        value={typeof problem === "object" ? problem.nameProblem : undefined}
      >
        {children}
      </NameProblem>
      {typeof problem === "string" && (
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
