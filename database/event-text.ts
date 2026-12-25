import type { Event, SenderKind } from "./generated/client.ts";
import { readJson, storable } from "./json.ts";

/** In characters. */
const SHORTEST_SEARCH = 3;
const LONGEST_SEARCH = 500;
const LATIN = new TextDecoder("windows-1252");

type SavedBody = Pick<Event, "headers"> & {
  body: Uint8Array;
  sender: { kind: SenderKind };
};

/** The text of a body as the panel shows it, or null when it is not text. */
export function readText(
  kind: SenderKind,
  contentType: string | null | undefined,
  body: Uint8Array,
) {
  const text = readBody(contentType, body);
  return text === null ? null : shown(kind, contentType, text);
}

function readBody(contentType: string | null | undefined, body: Uint8Array) {
  const named = /;\s*charset\s*=\s*"?([^\s;"]+)/i.exec(contentType ?? "")?.[1];
  for (const charset of [named, "utf-8", "windows-1252"]) {
    if (!charset) continue;
    try {
      return storable(new TextDecoder(charset, { fatal: true }).decode(body));
    } catch {
      // Not text in this charset, or nobody knows it.
    }
  }
  return null;
}

// https://docs.github.com/en/webhooks/using-webhooks/creating-webhooks: such a form has the JSON in its field `payload`.
function shown(
  kind: SenderKind,
  contentType: string | null | undefined,
  text: string,
) {
  const isForm =
    contentType?.split(";")[0]?.trim().toLowerCase() ===
    "application/x-www-form-urlencoded";
  const payload =
    kind === "github" && isForm
      ? new URLSearchParams(text).get("payload")
      : null;
  return storable(payload ?? text);
}

/**
 * The text of a body as it is saved for search: in small letters, as the sender wrote it and also with the signs that its
 * codes stand for. JSON is without the spaces between its parts, because the panel lays it out with others.
 */
export function searchable(
  kind: SenderKind,
  contentType: string | null | undefined,
  body: Uint8Array,
) {
  const sent = readBody(contentType, body);
  if (sent === null) return null;
  const text = shown(kind, contentType, sent) ?? sent;
  const isJson = readJson(text) !== undefined;
  const plain = isJson ? withoutSpaces(text) : text;
  const isForm = /^[\w.~*+%[\]-]+=\S*$/.test(sent);
  const texts = [
    // In a form a plus stands for a space, but not every sender knows that.
    ...(isForm ? [sent, decoded(sent.replaceAll("+", " "))] : []),
    plain,
    decoded(plain),
  ].map((one) => {
    const small = one.replaceAll("\0", "").toLowerCase();
    return isJson ? small : oneSpace(small);
  });
  const kept: string[] = [];
  for (const one of texts)
    if (!kept.some((other) => other.includes(one))) kept.push(one);
  return kept.join("\n");
}

/** What to look for in the saved texts when she types or pastes this. Any of them is a match. */
export function searchedTexts(typed: string) {
  const text = readSearch(typed);
  if (text === null) return [];
  const ways = [
    text,
    oneSpace(text),
    jsonPart(text, false),
    jsonPart(text, true),
  ];
  const texts = ways.flatMap((way) => {
    if (way === null) return [];
    const signs = decoded(way);
    // A code such as "%40" stands for a sign that is in nearly every event.
    return Array.from(signs).length < SHORTEST_SEARCH ? [way] : [way, signs];
  });
  return [...new Set(texts.map((one) => one.toLowerCase()))];
}

/** The text to search for, or null when it is too short or too long. */
export const readSearch = (typed: string) =>
  findSearchProblem(typed) ? null : trimmed(typed);

/** Why this is not searched for, in words, or nothing. */
export function findSearchProblem(typed: string) {
  const { length } = Array.from(trimmed(typed));
  if (length < SHORTEST_SEARCH)
    return `Type at least ${String(SHORTEST_SEARCH)} characters to search.`;
  if (length > LONGEST_SEARCH)
    return `Type at most ${String(LONGEST_SEARCH)} characters to search.`;
}

// Postgres refuses a text with a zero byte.
const trimmed = (typed: string) => typed.replaceAll("\0", "").trim();
const oneSpace = (text: string) => text.replace(/\s+/g, " ");

const STRING_OR_SPACES = /("[^"\\]*(?:\\.[^"\\]*)*(?:"|\\?$))|\s+/gs;

/** JSON without the spaces between its parts. Those inside its strings stay. */
const withoutSpaces = (json: string) =>
  json.replace(STRING_OR_SPACES, (_, string?: string) => string ?? "");

/** Null when it cannot be a part of a JSON text. A copied part can start in the middle of a string. */
function jsonPart(text: string, startsInString: boolean) {
  const whole = startsInString ? `"${text}` : text;
  const outside = whole.replace(STRING_OR_SPACES, (_, string?: string) =>
    string === undefined ? " " : '"',
  );
  // Between two of its values there is always a sign, so "98765 43210" is not JSON.
  if (
    !/^[ "{}[\],:\d.eE+\-truefalsn]*$/.test(outside) ||
    /[^ {}[\],:] [^ {}[\],:]/.test(outside)
  )
    return null;
  const part = withoutSpaces(whole);
  return startsInString ? part.slice(1) : part;
}

/** With the signs that a sender's JSON or form has codes for: "Smith \u0026 Sons", "asha%40example.com". */
const decoded = (text: string) =>
  text
    .replace(/\\(?:u([\da-f]{4})|([/"\\]))/gi, (_, code?: string, sign = "") =>
      code ? String.fromCharCode(parseInt(code, 16)) : String(sign),
    )
    .replace(/(?:%[\da-f]{2})+/gi, (codes) => {
      try {
        return decodeURIComponent(codes);
      } catch {
        const bytes = codes.slice(1).split("%");
        return LATIN.decode(
          Uint8Array.from(bytes, (byte) => parseInt(byte, 16)),
        );
      }
    })
    .replaceAll("\0", "");

/** The text of a saved event, all of it, as the panel shows it. */
export const textOf = (event: SavedBody) =>
  readText(event.sender.kind, contentTypeOf(event), event.body);

export const searchableOf = (event: SavedBody) =>
  searchable(event.sender.kind, contentTypeOf(event), event.body);

const contentTypeOf = (event: Pick<Event, "headers">) =>
  headersOf(event).find(({ name }) => name === "content-type")?.value;

export function headersOf({ headers }: Pick<Event, "headers">) {
  return (Array.isArray(headers) ? headers : []).flatMap((pair) => {
    const [name, value] = Array.isArray(pair) ? pair : [];
    return typeof name === "string" && typeof value === "string"
      ? [{ name, value }]
      : [];
  });
}
