import type { Event } from "database/client";
import { isAddedByOurHosts } from "database/host-headers";
import { rules } from "database/rules";

const REPLY_CHARACTERS_KEPT = 2_000;

// They belong to one connection, and ours to the app is another. fetch refuses to send the last three.
const CONNECTION_HEADERS = [
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
  "expect",
  "keep-alive",
  "upgrade",
];

type SavedEvent = Pick<Event, "id" | "receivedAt" | "body" | "headers">;

/** Sends the event to the app once and says how it went. It never throws. */
export async function send(event: SavedEvent, url: string) {
  const startedAt = new Date();
  const signal = AbortSignal.timeout(rules.replyWaitSeconds * 1000);
  try {
    const reply = await fetch(url, {
      method: "POST",
      headers: headersFor(event),
      body: event.body,
      redirect: "manual",
      signal,
    });
    return {
      outcome: reply.ok ? ("success" as const) : ("failure" as const),
      replyCode: reply.status,
      reason: null,
      replyText: await readStart(reply.body),
      startedAt,
      finishedAt: new Date(),
    };
  } catch (error) {
    return {
      outcome: "failure" as const,
      replyCode: null,
      reason: inWords(error, url, signal),
      replyText: null,
      startedAt,
      finishedAt: new Date(),
    };
  }
}

function headersFor(event: SavedEvent) {
  const headers = new Headers();
  for (const pair of Array.isArray(event.headers) ? event.headers : []) {
    const [name, value] = Array.isArray(pair) ? pair : [];
    if (typeof name !== "string" || typeof value !== "string") continue;
    if (!CONNECTION_HEADERS.includes(name) && !isAddedByOurHosts(name))
      headers.append(name, value);
  }
  headers.set("Catchup-Event-Id", event.id);
  headers.set("Catchup-Received-At", event.receivedAt.toISOString());
  return headers;
}

/** Reads no further than it has to, so an app that answers with a huge file or never ends its reply costs us little. */
async function readStart(body: ReadableStream<Uint8Array> | null) {
  let text = "";
  try {
    const decoder = new TextDecoder();
    for await (const chunk of body ?? []) {
      text += decoder.decode(chunk, { stream: true });
      if (text.length >= REPLY_CHARACTERS_KEPT * 2) break;
    }
  } catch (error) {
    // The reply code has arrived, so the try is decided whatever happens to the text.
    console.error("The rest of a reply could not be read:", error);
  }
  // Postgres cannot store the character 0 in a text.
  return Array.from(text.replaceAll("\0", "\uFFFD"))
    .slice(0, REPLY_CHARACTERS_KEPT)
    .join("");
}

function inWords(error: unknown, url: string, signal: AbortSignal) {
  // fetch refuses such a URL, and its message repeats the password.
  const { username, password } = URL.parse(url) ?? {};
  if (username || password)
    return "the app's URL has a user name or password in it, and those cannot be sent";
  const cause = error instanceof Error ? (error.cause ?? error) : error;
  const code =
    cause instanceof Error && "code" in cause ? String(cause.code) : "";
  if (signal.aborted || code === "UND_ERR_CONNECT_TIMEOUT")
    return `no answer within ${String(rules.replyWaitSeconds)} seconds`;
  switch (code) {
    case "ECONNREFUSED":
      return "the connection was refused";
    case "ENOTFOUND":
      return "the address was not found";
    case "ETIMEDOUT":
    case "ENETUNREACH":
    case "EHOSTUNREACH":
      return "the address could not be reached";
    case "ECONNRESET":
    case "UND_ERR_SOCKET":
      return "the connection was closed before an answer";
    default: {
      const message = cause instanceof Error ? cause.message : String(cause);
      return message
        ? `the request failed: ${message}`
        : "the request failed, and no reason was given. An answer with code 407 does this.";
    }
  }
}
