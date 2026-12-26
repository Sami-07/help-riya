"use client";

import { unstable_rethrow } from "next/navigation";
import {
  createContext,
  startTransition,
  useActionState,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { WorkingButton } from "./working-button";

type Problem = string | { nameProblem: string } | undefined;
type Result = { problem: Problem; sentName: FormDataEntryValue | null };

export const NameProblem = createContext<
  { text: string; sentName: Result["sentName"] } | undefined
>(undefined);

/** An action that stays on the page shows "Saved" for a moment when it finds no problem. */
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
  const [result, submit, isWorking] = useActionState(
    async (_: Result | undefined, form: FormData): Promise<Result> => {
      const sentName = form.get("name");
      try {
        return { problem: await action(form), sentName };
      } catch (error) {
        unstable_rethrow(error);
        return {
          problem:
            "No answer came back, so this may not be saved. Reload the page to see before you try again.",
          sentName,
        };
      }
    },
    undefined,
  );
  const [seen, setSeen] = useState<Result>();
  useEffect(() => {
    const timer = setTimeout(() => {
      setSeen(result);
    }, 2_000);
    return () => {
      clearTimeout(timer);
    };
  }, [result]);
  const problem = result?.problem;
  const isSaved = result && !problem && result !== seen && !isWorking;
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
        value={
          result && typeof problem === "object"
            ? { text: problem.nameProblem, sentName: result.sentName }
            : undefined
        }
      >
        {children}
      </NameProblem>
      {typeof problem === "string" && (
        <p role="alert" className="text-sm text-trouble">
          {problem}
        </p>
      )}
      <div className="flex items-center gap-3">
        <WorkingButton
          type="submit"
          size="lg"
          isWorking={isWorking}
          workingText={workingText}
        >
          {button}
        </WorkingButton>
        {/* Always here: a screen reader tells only what changes in it. */}
        <p role="status" className="text-sm text-muted-foreground">
          {isSaved && "Saved"}
        </p>
      </div>
    </form>
  );
}
