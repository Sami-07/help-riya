import { storable } from "./json.ts";
import type { Event, SenderKind } from "./generated/client.ts";

/** The text of a body as the panel shows it, or null when it is not text. */
export function readText(
  kind: SenderKind,
  contentType: string | null | undefined,
  body: Uint8Array,
) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(body);
    const isForm =
      contentType?.split(";")[0]?.trim().toLowerCase() ===
      "application/x-www-form-urlencoded";
    // https://docs.github.com/en/webhooks/using-webhooks/creating-webhooks: such a form has the JSON in its field `payload`.
    const payload =
      kind === "github" && isForm
        ? new URLSearchParams(text).get("payload")
        : null;
    return storable(payload ?? text);
  } catch {
    return null;
  }
}

/** The text of a body as it is saved for search. */
export function searchable(text: string) {
  const isForm = /^[\w.~*+%[\]-]+=\S*$/.test(text);
  return decoded(isForm ? text.replaceAll("+", " ") : text);
}

/**
 * In small letters, and with the signs themselves where a sender's JSON or form has codes for them: "Smith \u0026 Sons",
 * "asha%40example.com". What she types goes through it too, because she may paste it from a payload.
 */
export function decoded(text: string) {
  return (
    text
      .replace(
        /\\(?:u([\da-f]{4})|([/"\\]))/gi,
        (_, code?: string, sign = "") =>
          code ? String.fromCharCode(parseInt(code, 16)) : String(sign),
      )
      .replace(/(?:%[\da-f]{2})+/gi, (codes) => {
        try {
          return decodeURIComponent(codes);
        } catch {
          return codes;
        }
      })
      // Postgres refuses a text with a zero byte.
      .replaceAll("\0", "")
      .toLowerCase()
  );
}

/** The text of a saved event, all of it. */
export function textOf(
  event: Pick<Event, "headers" | "body"> & { sender: { kind: SenderKind } },
) {
  const contentType = headersOf(event).find(
    ({ name }) => name === "content-type",
  );
  return readText(event.sender.kind, contentType?.value, event.body);
}

export function headersOf({ headers }: Pick<Event, "headers">) {
  return (Array.isArray(headers) ? headers : []).flatMap((pair) => {
    const [name, value] = Array.isArray(pair) ? pair : [];
    return typeof name === "string" && typeof value === "string"
      ? [{ name, value }]
      : [];
  });
}
