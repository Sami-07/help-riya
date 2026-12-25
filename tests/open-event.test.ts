import { setTimeout as sleep } from "node:timers/promises";
import { SEARCHES_AT_ONCE } from "database/events";
import type { ReactNode } from "react";
import { expect, test, vi } from "vitest";
import { pool, sendTo } from "./event-path.ts";

const login = vi.hoisted(() => ({ accountId: "" }));

// Clerk signs in only with its own servers. Everything after the sign-in is real.
vi.mock("../dashboard/lib/account.ts", async () => {
  const { prisma } = await import("./event-path.ts");
  const { findSendersAndApps } = await import("database/account");
  return {
    prisma,
    prismaFor: () => prisma,
    getAccount: () => ({ id: login.accountId, timeZone: "Asia/Kolkata" }),
    getSendersAndApps: () => findSendersAndApps(prisma, login.accountId),
  };
});

// Not plain imports: the types of the dashboard are checked with its own settings, not with those of the tests.
const { createElement } = await vi.importActual<{
  createElement: (type: unknown, props: object, child: ReactNode) => ReactNode;
}>("../dashboard/node_modules/react/index.js");
const { renderToReadableStream } = await vi.importActual<{
  renderToReadableStream: (page: ReactNode) => Promise<AsyncIterable<Buffer>>;
}>("../dashboard/node_modules/react-dom/server.js");

// The panel slides in only in a browser. What is inside it is real.
vi.mock("../dashboard/components/side-panel.tsx", async () => {
  const { Sheet } = await vi.importActual<{ Sheet: unknown }>(
    "../dashboard/components/ui/sheet.tsx",
  );
  return {
    SidePanel: ({ children }: { children: ReactNode }) =>
      createElement(Sheet, { open: true }, children),
  };
});

test("an event opens while the search of the list beside it is still waiting, and Newer and Older come later", async () => {
  const { default: EventsPage } = await vi.importActual<{
    default: (props: {
      searchParams: Promise<Record<string, string>>;
    }) => Promise<ReactNode>;
  }>("../dashboard/app/(dashboard)/events/page.tsx");
  const { accountId, post, events } = await sendTo([], "stripe");
  login.accountId = accountId;
  await post('{"type":"charge.failed","email":"asha@example.com"}');
  const [event] = await events();
  const searchParams = Promise.resolve({
    search: "asha@example.com",
    event: event?.id ?? "",
  });

  const others = await pool.connect();
  await others.query("begin");
  await others.query(
    "select pg_advisory_xact_lock(hashtext('search'), place) from generate_series(1, $1::int) place",
    [SEARCHES_AT_ONCE],
  );
  const read = async () => {
    const page = createElement("main", {}, await EventsPage({ searchParams }));
    const parts = (await renderToReadableStream(page))[Symbol.asyncIterator]();
    const decoder = new TextDecoder();
    const next = async () => {
      const part = await parts.next();
      return part.done ? null : decoder.decode(part.value, { stream: true });
    };
    return { first: await next(), next };
  };
  const reading = read();
  try {
    const opened = await Promise.race([reading, sleep(4_000, null)]);
    expect(opened?.first).toContain("charge.failed");
    expect(opened?.first).not.toContain("1 of 1");
  } finally {
    await others.query("rollback");
    others.release();
  }
  const { next } = await reading;
  let rest = "";
  for (let part = await next(); part !== null; part = await next())
    rest += part;
  expect(rest).toContain("1 of 1");
});
