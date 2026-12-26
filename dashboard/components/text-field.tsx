"use client";

import { use, type ComponentProps } from "react";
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
  return (
    <TextField
      label="Name"
      name="name"
      maxLength={80}
      problem={use(NameProblem)}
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
