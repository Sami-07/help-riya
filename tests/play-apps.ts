import { once } from "node:events";
import {
  createServer,
  type IncomingHttpHeaders,
  type OutgoingHttpHeaders,
} from "node:http";

type Answer = {
  status: number;
  afterMs?: number;
  /** Holds the answer back until this is over. */
  after?: Promise<unknown>;
  headers?: OutgoingHttpHeaders;
  body?: string | Buffer;
  /** Keeps the answer open after its body, as a stream does. */
  staysOpen?: boolean;
};

const switches = {
  working: { status: 200, body: "OK" },
  slow: { status: 200, afterMs: 500, body: "OK" },
  "too slow": { status: 200, afterMs: 15_000, body: "OK" },
  failing: { status: 500, body: "Something broke" },
} satisfies Record<string, Answer>;

// A test can put its own clock at another time while a request of the worker comes in.
const RealDate = Date;

export type ReceivedRequest = {
  eventId: string;
  method: string | undefined;
  headers: IncomingHttpHeaders;
  body: Buffer;
  at: number;
  closedAt?: number;
};

export type PlayedApp = {
  url: string;
  switch: keyof typeof switches;
  /** Answers one request in another way than the switch says. */
  answer?: (request: ReceivedRequest) => Answer | undefined;
  requests: ReceivedRequest[];
  open: number;
  mostOpen: number;
};

/** A real HTTP server that plays the apps of an account. It writes down every request it gets. */
export async function playApps() {
  const apps = new Map<string, PlayedApp>();
  const total = { open: 0, mostOpen: 0 };

  const server = createServer((incoming, outgoing) => {
    const app = apps.get(incoming.url ?? "");
    if (!app) {
      outgoing.writeHead(404).end();
      return;
    }
    const at = RealDate.now();
    for (const count of [app, total]) {
      count.open += 1;
      count.mostOpen = Math.max(count.mostOpen, count.open);
    }
    const chunks: Buffer[] = [];
    let timer: NodeJS.Timeout | undefined;
    const closed = new Promise<void>((resolve) => {
      outgoing.on("close", () => {
        app.open -= 1;
        total.open -= 1;
        clearTimeout(timer);
        resolve();
      });
    });
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      const request: ReceivedRequest = {
        eventId: String(incoming.headers["catchup-event-id"]),
        method: incoming.method,
        headers: incoming.headers,
        body: Buffer.concat(chunks),
        at,
      };
      app.requests.push(request);
      void closed.then(() => (request.closedAt = RealDate.now()));
      const answer: Answer = app.answer?.(request) ?? switches[app.switch];
      const sendAnswer = () => {
        outgoing.writeHead(answer.status, answer.headers);
        outgoing.write(answer.body ?? "");
        if (!answer.staysOpen) outgoing.end();
      };
      const wait = () => {
        timer = setTimeout(sendAnswer, answer.afterMs ?? 0);
      };
      if (answer.after) void answer.after.then(wait);
      else wait();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("The server has no port");
  const { port } = address;
  const addAt = (path: string, url: string) => {
    const app: PlayedApp = {
      url,
      switch: "working",
      requests: [],
      open: 0,
      mostOpen: 0,
    };
    apps.set(path, app);
    return app;
  };

  return {
    total,
    byUrl: (url: string) => [...apps.values()].find((app) => app.url === url),
    all: () => [...apps.values()],
    add: () => {
      const path = `/app-${String(apps.size + 1)}`;
      return addAt(path, `http://127.0.0.1:${String(port)}${path}`);
    },
    /** An app that another server answers for, so that what it gets can be written down here. */
    addHosted: (url: string) => addAt(url, url),
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}
