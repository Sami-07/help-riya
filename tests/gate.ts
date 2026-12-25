import { once } from "node:events";
import { connect, createServer, type Socket } from "node:net";

/** Stands between the worker and Postgres. While it is shut, every connection is cut and no new one gets through. */
export async function openGate(databaseUrl: string) {
  const sockets = new Set<Socket>();
  let isShut = false;
  let silenceOn: string | undefined;
  let loseCommitAfter: string | undefined;
  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    if (isShut) {
      socket.destroy();
      return;
    }
    const postgres = connect(Number(new URL(databaseUrl).port), "127.0.0.1");
    let isSilent = false;
    let losesNextCommit = false;
    let isCommitSent = false;
    sockets.add(socket).add(postgres);
    socket.on("data", (data) => {
      if (silenceOn && data.includes(silenceOn)) {
        silenceOn = undefined;
        isSilent = true;
      }
      if (loseCommitAfter && data.includes(loseCommitAfter)) {
        loseCommitAfter = undefined;
        losesNextCommit = true;
      }
      if (losesNextCommit && data.includes("COMMIT")) isCommitSent = true;
      if (!isSilent) postgres.write(data);
    });
    postgres.on("data", (data) => {
      if (isCommitSent) socket.destroy();
      else if (!isSilent) socket.write(data);
    });
    // Postgres does not hear that a silent connection was closed.
    socket.on("close", () => {
      sockets.delete(socket);
      if (!isSilent) postgres.destroy();
    });
    postgres.on("error", () => socket.destroy());
    postgres.on("close", () => {
      sockets.delete(postgres);
      socket.destroy();
    });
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
    /** The next connection that sends this text stays open and carries nothing any more. */
    silenceNextThatSends: (text: string) => {
      silenceOn = text;
    },
    /** The next transaction that sends this text is committed, and its connection is cut instead of saying so. */
    loseAnswerToCommitAfter: (text: string) => {
      loseCommitAfter = text;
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
