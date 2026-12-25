import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

export const PLAYED_API_KEY = "re_played";

type Email = {
  from: string;
  to: string[];
  subject: string;
  html: string;
  text: string;
};
type Ask = { key: string; at: number; email: Email };
type Answer = { status: number; body: object; afterMs?: number };

const refuse = (statusCode: number, name: string, message: string) => ({
  status: statusCode,
  body: { statusCode, name, message },
});

/**
 * A real HTTP server that plays Resend, after its documentation of the API, the errors and the idempotency keys. It
 * writes down what it was asked and what it sent.
 */
export async function playResend() {
  const asks: Ask[] = [];
  const sent = new Map<string, { id: string; json: string; email: Email }>();
  const resend = {
    /** Every request, also the ones that sent nothing. */
    asks,
    /** The emails that went out, by their idempotency key. */
    sent,
    /** Answers one request in another way. It is asked before the email goes out. */
    answer: undefined as ((ask: Ask) => Answer | undefined) | undefined,
    /** The email goes out at once, and the answer comes later. */
    answersAfterMs: 0,
    url: "",
    /** Cuts off who still waits for an answer and forgets everything, but keeps its address. */
    reset: () => {
      server.closeAllConnections();
      asks.length = 0;
      sent.clear();
      resend.answer = undefined;
      resend.answersAfterMs = 0;
    },
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };

  const send = (key: string, json: string, email: Email): Answer => {
    const before = sent.get(key);
    if (before && before.json !== json)
      return refuse(
        409,
        "invalid_idempotent_request",
        "This idempotency key has been used with this HTTP method and endpoint within the last 24 hours, but the request body was modified and doesn't match the original request.",
      );
    const { id } = before ?? { id: randomUUID() };
    sent.set(key, { id, json, email });
    return { status: 200, body: { id } };
  };

  const server = createServer((incoming, outgoing) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      const { headers, method, url } = incoming;
      const json = Buffer.concat(chunks).toString();
      const key = String(headers["idempotency-key"] ?? "");
      let answer: Answer;
      if (method !== "POST" || url !== "/emails")
        answer = refuse(
          404,
          "not_found",
          "The requested endpoint does not exist.",
        );
      else if (headers.authorization !== `Bearer ${PLAYED_API_KEY}`)
        answer = refuse(401, "validation_error", "API key is invalid");
      else if (!headers["user-agent"])
        answer = refuse(403, "validation_error", "Missing User-Agent");
      else if (key.length < 1 || key.length > 256)
        answer = refuse(
          400,
          "invalid_idempotency_key",
          "Idempotency keys, if present, must have between 1 and 256 characters.",
        );
      else {
        const email = JSON.parse(json) as Email;
        const ask = { key, at: Date.now(), email };
        asks.push(ask);
        answer = resend.answer?.(ask) ?? send(key, json, email);
      }
      setTimeout(() => {
        outgoing.writeHead(answer.status, {
          "content-type": "application/json",
        });
        outgoing.end(JSON.stringify(answer.body));
      }, answer.afterMs ?? resend.answersAfterMs);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("The server has no port");
  resend.url = `http://127.0.0.1:${String(address.port)}`;
  return resend;
}
