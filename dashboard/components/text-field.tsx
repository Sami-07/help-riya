"use client";

import { use, useRef, useSyncExternalStore, type ComponentProps } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NameProblem } from "./action-form";

export function TextField({
  label,
  name,
  problem,
  ...props
}: ComponentProps<typeof Input> & {
  label: string;
  name: string;
  problem?: string;
}) {
  const problemId = `${name}-problem`;
  return (
    <div className="space-y-2">
      <Label htmlFor={name}>{label}</Label>
      <Input
        id={name}
        name={name}
        required
        autoComplete="off"
        aria-invalid={problem ? true : undefined}
        aria-describedby={problem && problemId}
        {...props}
      />
      {problem && (
        <p id={problemId} role="alert" className="text-sm text-trouble">
          {problem}
        </p>
      )}
    </div>
  );
}

export function NameField(
  props: Omit<ComponentProps<typeof TextField>, "label" | "name" | "problem">,
) {
  const problem = use(NameProblem);
  const input = useRef<HTMLInputElement>(null);
  // Read from the field: what was typed before React was there, or put there by the browser, is told to nobody.
  const value = useSyncExternalStore(
    (onChange) => {
      const field = input.current;
      field?.addEventListener("input", onChange);
      return () => field?.removeEventListener("input", onChange);
    },
    () => input.current?.value,
    () => undefined,
  );
  return (
    <TextField
      ref={input}
      label="Name"
      name="name"
      maxLength={80}
      problem={value === problem?.sentName ? problem?.text : undefined}
      {...props}
    />
  );
}

export function UrlField(
  props: Omit<ComponentProps<typeof TextField>, "label" | "name">,
) {
  return (
    <TextField
      label="URL"
      name="url"
      type="url"
      placeholder="https://orders.example.com/webhooks"
      className="font-mono"
      {...props}
    />
  );
}
