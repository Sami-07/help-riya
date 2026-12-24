import { once } from "node:events";
import { connect, createServer, type Socket } from "node:net";

/** Stands between the worker and Postgres. While it is shut, every connection is cut and no new one gets through. */
export async function openGate(databaseUrl: string) {
  const sockets = new Set<Socket>();
  let isShut = false;
  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    if (isShut) {
      socket.destroy();
      return;
    }
    const postgres = connect(Number(new URL(databaseUrl).port), "127.0.0.1");
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      postgres.destroy();
    });
    postgres.on("error", () => socket.destroy());
    postgres.on("close", () => socket.destroy());
    socket.pipe(postgres).pipe(socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("The server has no port");
  const cut = () => {
    for (const socket of sockets) socket.destroy();
  };
  const url = new URL(databaseUrl);
  url.port = String(address.port);
  return {
    url: url.href,
    shut: () => {
      isShut = true;
      cut();
    },
    open: () => {
      isShut = false;
    },
    close: async () => {
      cut();
      server.close();
      await once(server, "close");
    },
  };
}
