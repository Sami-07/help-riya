import type { ComponentProps } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export function TextField({
  label,
  name,
  ...props
}: ComponentProps<typeof Input> & { label: string; name: string }) {
  return (
    <div className="space-y-2">
      <Label htmlFor={name}>{label}</Label>
      <Input id={name} name={name} required autoComplete="off" {...props} />
    </div>
  );
}

export function NameField(
  props: Omit<ComponentProps<typeof TextField>, "label" | "name">,
) {
  return <TextField label="Name" name="name" maxLength={80} {...props} />;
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
