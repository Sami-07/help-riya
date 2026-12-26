import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { Readable } from "node:stream";

/** Serves the receiver over HTTP on this machine. On Vercel the platform does this part. */
export async function serve(
  answer: (request: Request) => Promise<Response>,
  port = 0,
) {
  const server = createServer((incoming, outgoing) => {
    const request = toRequest(incoming);
    answer(request)
      .then(async (response) => {
        outgoing.writeHead(
          response.status,
          Object.fromEntries(response.headers),
        );
        outgoing.end(await response.text());
        // What nobody read of a body would block the next request on this connection.
        if (!request.body?.locked)
          await request.body?.pipeTo(new WritableStream());
      })
      .catch((error: unknown) =>
        outgoing.destroy(error instanceof Error ? error : undefined),
      );
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("The server has no port");
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

function toRequest(incoming: IncomingMessage) {
  const headers = new Headers();
  for (const [name, values] of Object.entries(incoming.headersDistinct)) {
    for (const value of values ?? []) headers.append(name, value);
  }
  const { method = "GET" } = incoming;
  return new Request(
    new URL(
      incoming.url ?? "/",
      `http://${incoming.headers.host ?? "127.0.0.1"}`,
    ),
    {
      method,
      headers,
      body:
        method === "GET" || method === "HEAD" ? null : Readable.toWeb(incoming),
      duplex: "half",
    },
  );
}
