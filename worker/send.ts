import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { pipeline } from "node:stream";
import {
  constants,
  createBrotliDecompress,
  createGunzip,
  createInflate,
  type BrotliDecompress,
  type Gunzip,
  type Inflate,
} from "node:zlib";
import type { Event } from "database/client";
import { isAddedByOurHosts } from "database/host-headers";
import { rules } from "database/rules";
import {
  RequestFilteringHttpAgent,
  RequestFilteringHttpsAgent,
} from "request-filtering-agent";

const REPLY_CHARACTERS_KEPT = 2_000;

// They belong to one connection, and ours to the app is another.
const CONNECTION_HEADERS = [
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
  "trailer",
  "expect",
  "keep-alive",
  "upgrade",
];

// For apps on the developer's own machine. A live worker never has it, so that no app can be a way into our network.
const SENDS_TO_PRIVATE_ADDRESSES =
  process.env.SEND_TO_PRIVATE_ADDRESSES === "true";

// Checked at the moment of connecting, because a public name can point at a private address.
const PUBLIC_ADDRESSES_ONLY = {
  allowPrivateIPAddress: true,
  allowMetaIPAddress: true,
  filter: (_address: string, { range }: { range: string }) => {
    if (range !== "unicast" && !SENDS_TO_PRIVATE_ADDRESSES)
      throw Object.assign(new Error(), { code: "PRIVATE_ADDRESS" });
    return true;
  },
  // The rest is what Node's own agent has.
  keepAlive: true,
  scheduling: "lifo" as const,
  timeout: 5_000,
};
const httpAgent = new RequestFilteringHttpAgent(PUBLIC_ADDRESSES_ONLY);
const httpsAgent = new RequestFilteringHttpsAgent(PUBLIC_ADDRESSES_ONLY);

// Its three forms in RFC 9110, section 5.6.7. The last one does not name its zone, which is GMT too.
const HTTP_DATE =
  /^(\w{3}, \d\d \w{3} \d{4} [\d:]{8} GMT|\w{6,9}, \d\d-\w{3}-\d\d [\d:]{8} GMT|\w{3} \w{3} [ \d]\d [\d:]{8} \d{4})$/;

type SavedEvent = Pick<Event, "id" | "receivedAt" | "body" | "headers">;

/** Sends the event to the app once and says how it went. It never throws. */
export async function send(event: SavedEvent, url: string) {
  const startedAt = new Date();
  const signal = AbortSignal.timeout(rules.replyWaitSeconds * 1000);
  try {
    const reply = await post(event, url, signal);
    const replyCode = reply.statusCode ?? 0;
    const replyText = await readStart(decompress(reply));
    const finishedAt = new Date();
    return {
      outcome:
        replyCode >= 200 && replyCode < 300
          ? ("success" as const)
          : ("failure" as const),
      replyCode,
      reason: null,
      replyText,
      startedAt,
      finishedAt,
      askedToWaitUntil: readRetryAfter(reply, finishedAt),
    };
  } catch (error) {
    return {
      outcome: "failure" as const,
      replyCode: null,
      reason: inWords(error, url, signal),
      replyText: null,
      startedAt,
      finishedAt: new Date(),
      askedToWaitUntil: null,
    };
  }
}

/** Until when the app asks us to wait, or null. A wrong or hostile value must not hold an event back for days. */
function readRetryAfter({ statusCode, headers }: IncomingMessage, now: Date) {
  const asked = headers["retry-after"];
  if (!asked || (statusCode !== 429 && statusCode !== 503)) return null;
  const isSeconds = /^\d+$/.test(asked);
  if (!isSeconds && !HTTP_DATE.test(asked)) return null;
  const until = isSeconds
    ? now.getTime() + Number(asked) * 1000
    : Date.parse(asked.endsWith("GMT") ? asked : `${asked} GMT`);
  if (Number.isNaN(until)) return null;
  const longestWait = Math.max(0, ...rules.secondsBetweenTries) * 1000;
  return new Date(Math.min(until, now.getTime() + longestWait));
}

// Not fetch: it sends an event again by itself after an answer of 421, and hides the code of a 407.
function post(event: SavedEvent, url: string, signal: AbortSignal) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const { protocol, username, password } = new URL(url);
    if (username || password)
      throw Object.assign(new Error(), { code: "PASSWORD_IN_URL" });
    const isHttps = protocol === "https:";
    const { request } = isHttps ? https : http;
    const agent = isHttps ? httpsAgent : httpAgent;
    const sending = request(url, { method: "POST", signal, agent });
    sending.on("response", resolve);
    sending.on("error", reject);
    // An answer of 101 that changes the protocol gives neither of the two. After one of them this does nothing.
    sending.on("close", () => {
      reject(Object.assign(new Error(), { code: "NO_ANSWER" }));
    });
    sending.setHeaders(headersFor(event));
    sending.end(event.body);
  });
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

/** The sender's `Accept-Encoding` is passed on, so an app may compress its answer. */
function decompress(reply: IncomingMessage) {
  // What has arrived can be read before the end is there.
  const early = {
    flush: constants.Z_SYNC_FLUSH,
    finishFlush: constants.Z_SYNC_FLUSH,
  };
  // The reader of the last stream gets the errors of both.
  const through = (decoder: Gunzip | Inflate | BrotliDecompress) =>
    pipeline(reply, decoder, () => undefined);
  switch (reply.headers["content-encoding"]) {
    case "gzip":
      return through(createGunzip(early));
    case "deflate":
      return through(createInflate(early));
    case "br":
      return through(createBrotliDecompress());
    default:
      return reply;
  }
}

/**
 * Reads no further than it has to, so an app that answers with a huge file or never ends its reply costs us little. Null
 * when nothing of it could be read, and empty when the app sent nothing.
 */
async function readStart(body: AsyncIterable<Uint8Array>) {
  let text = "";
  try {
    const decoder = new TextDecoder();
    for await (const chunk of body) {
      text += decoder.decode(chunk, { stream: true });
      if (text.length >= REPLY_CHARACTERS_KEPT * 2) break;
    }
  } catch (error) {
    // The reply code has arrived, so the try is decided whatever happens to the text.
    console.error("The rest of a reply could not be read:", error);
    if (text === "") return null;
  }
  // Postgres cannot store the character 0 in a text.
  return Array.from(text.replaceAll("\0", "\uFFFD"))
    .slice(0, REPLY_CHARACTERS_KEPT)
    .join("");
}

function inWords(error: unknown, url: string, signal: AbortSignal) {
  if (signal.aborted)
    return `no answer within ${String(rules.replyWaitSeconds)} seconds`;
  const code =
    error instanceof Error && "code" in error ? String(error.code) : "";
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
    case "EPIPE":
      return "the connection was closed before an answer";
    case "NO_ANSWER":
      return "the request ended without an answer, as with a WebSocket address";
    case "PRIVATE_ADDRESS":
      return "the app's URL points at a private address, and we do not send to those";
    case "PASSWORD_IN_URL":
      return "the app's URL has a user name or password in it, and those cannot be sent";
    default:
      return `the request failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}
