import type { SenderKind } from "database/client";

const emailFields = {
  stripe: [
    "data.object.receipt_email",
    "data.object.billing_details.email",
    "data.object.customer_details.email",
    "data.object.customer_email",
  ],
  shopify: ["email", "contact_email", "customer.email"],
  github: [],
  other: [],
};

export function readEvent(
  kind: SenderKind,
  headers: Headers,
  body: Uint8Array,
) {
  const bodyText = readText(body);
  const json = readJson(bodyText);
  if (json === undefined)
    return { bodyText, type: null, senderEventId: null, customerEmail: null };

  const customerEmail =
    emailFields[kind]
      .map((path) => filled(at(json, path)))
      .find((email) => email !== null)
      ?.toLowerCase() ?? null;

  switch (kind) {
    case "stripe":
      return {
        bodyText,
        type: filled(at(json, "type")),
        senderEventId: filled(at(json, "id")),
        customerEmail,
      };
    case "shopify":
      return {
        bodyText,
        type: filled(headers.get("X-Shopify-Topic")),
        senderEventId: filled(headers.get("X-Shopify-Webhook-Id")),
        customerEmail,
      };
    case "github":
      return {
        bodyText,
        type: filled(headers.get("X-GitHub-Event")),
        senderEventId: filled(headers.get("X-GitHub-Delivery")),
        customerEmail,
      };
    case "other":
      return { bodyText, type: null, senderEventId: null, customerEmail };
  }
}

function readText(body: Uint8Array) {
  try {
    return storable(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return null;
  }
}

function readJson(text: string | null): unknown {
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function at(json: unknown, path: string) {
  let value = json;
  for (const key of path.split(".")) {
    if (typeof value !== "object" || value === null) return undefined;
    value = Reflect.get(value, key);
  }
  return value;
}

function filled(value: unknown) {
  return typeof value === "string" && value !== "" ? storable(value) : null;
}

// A Postgres text column cannot hold a zero byte, and a save must never fail on a field we read.
function storable(text: string) {
  return text.includes("\0") ? null : text;
}
