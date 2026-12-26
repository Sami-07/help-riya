import type { ComponentProps, ReactNode } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { FormState } from "@/lib/sign-in-flows";
import { WorkingButton } from "./working-button";

type Field = Omit<ComponentProps<typeof Input>, "id"> & {
  /** As Clerk names it in its errors. */
  name: string;
  label: string;
  hint?: string;
};

export function AuthForm({
  fields,
  button,
  workingText,
  isLoaded,
  state: { working, problems },
  onSubmit,
  children,
}: {
  fields: Field[];
  button: string;
  workingText: string;
  isLoaded: boolean;
  state: FormState;
  onSubmit: (read: (name: string) => string) => Promise<void>;
  children?: ReactNode;
}) {
  const others = problems.filter(
    ({ field }) => !fields.some(({ name }) => name === field),
  );
  return (
    <form
      className="space-y-5"
      // Not the form's `action`: React runs that as a transition, and Clerk's change of page waits for transitions to end.
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        // It never rejects: what goes wrong comes back in `state`.
        void onSubmit((name) => {
          const value = form.get(name);
          return typeof value === "string" ? value : "";
        });
      }}
    >
      {fields.map(({ label, hint, ...input }) => {
        const { name } = input;
        const problem = problems.find(({ field }) => field === name);
        const note = problem ? `${name}-problem` : hint && `${name}-hint`;
        return (
          <div key={name} className="space-y-2">
            <Label htmlFor={name}>{label}</Label>
            <Input
              id={name}
              required
              aria-invalid={problem ? true : undefined}
              aria-describedby={note}
              {...input}
            />
            {problem ? (
              <p id={note} role="alert" className="text-sm text-trouble">
                {problem.text}
              </p>
            ) : (
              hint && (
                <p id={note} className="text-sm text-muted-foreground">
                  {hint}
                </p>
              )
            )}
          </div>
        );
      })}
      {others.map(({ text, link }) => (
        <p
          key={text}
          role="alert"
          className="text-sm wrap-anywhere text-trouble"
        >
          {text}
          {link && (
            <>
              {" "}
              <a href={link.href} className="underline underline-offset-4">
                {link.text}
              </a>
            </>
          )}
        </p>
      ))}
      {children}
      <WorkingButton
        type="submit"
        size="lg"
        className="w-full"
        isWorking={!isLoaded || working === "form"}
        workingText={working === "form" ? workingText : "Loading"}
        disabled={working !== null}
      >
        {button}
      </WorkingButton>
    </form>
  );
}
