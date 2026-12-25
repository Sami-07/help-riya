import type { SenderKind } from "database/client";

export const senderKinds: { kind: SenderKind; label: string }[] = [
  { kind: "stripe", label: "Stripe" },
  { kind: "shopify", label: "Shopify" },
  { kind: "github", label: "GitHub" },
  { kind: "other", label: "Other" },
];
