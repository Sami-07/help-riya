import { randomUUID } from "node:crypto";
import { addSender, createAccount } from "database/account";
import { expect, test, vi } from "vitest";
import { POST } from "../dashboard/app/(dashboard)/test/send/route.ts";
import { prisma, served } from "./event-path.ts";

const login = vi.hoisted(() => ({ accountId: "" }));

// Clerk signs in only with its own servers. Everything after the sign-in is real.
vi.mock("../dashboard/lib/account.ts", async () => {
  const { prisma } = await import("./event-path.ts");
  return { prisma, getAccount: () => ({ id: login.accountId }) };
});

const OWN = "https://catchup.example";

async function press(headers: Record<string, string>, appIds: string[] = []) {
  vi.stubEnv("RECEIVER_URL", served.url);
  const account = await createAccount(prisma, {
    clerkUserId: `user_${randomUUID()}`,
    email: "riya@shop.in",
    hasRealInbox: true,
  });
  login.accountId = account.id;
  const { id: senderId } = await addSender(prisma, {
    accountId: account.id,
    kind: "stripe",
    name: "Stripe",
  });
  const batchId = randomUUID();
  const { status } = await POST(
    new Request(`${OWN}/test/send`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        batchId,
        senderId,
        sample: "payment_succeeded",
        count: 1,
        appIds,
      }),
    }),
  );
  return {
    status,
    batches: await prisma.testBatch.findMany({
      where: { id: batchId },
      select: { askedFor: true, accepted: true, refused: true },
    }),
    events: await prisma.event.count({ where: { senderId } }),
  };
}

const HOST = { Host: "catchup.example" };

test.each([
  ["a browser of today", { Origin: OWN, "Sec-Fetch-Site": "same-origin" }],
  ["an old browser", { ...HOST, Origin: OWN }],
  [
    "an old browser, behind a proxy",
    { Host: "inside", "X-Forwarded-Host": "catchup.example", Origin: OWN },
  ],
])("a press of Send in %s sends the samples", async (_in, headers) => {
  expect(await press(headers)).toEqual({
    status: 204,
    batches: [{ askedFor: 1, accepted: 1, refused: 0 }],
    events: 1,
  });
});

test.each([
  [
    "another site",
    {
      ...HOST,
      Origin: "https://evil.example",
      "Sec-Fetch-Site": "cross-site",
    },
  ],
  [
    "another address of the same site",
    {
      ...HOST,
      Origin: "https://other.catchup.example",
      "Sec-Fetch-Site": "same-site",
    },
  ],
  [
    "another site in an old browser",
    { ...HOST, Origin: "https://evil.example" },
  ],
  ["a hidden origin in an old browser", { ...HOST, Origin: "null" }],
  ["a sender that names no origin", HOST],
  ["a sender that names nothing", {}],
])("a POST from %s is refused and sends nothing", async (_from, headers) => {
  expect(await press(headers)).toEqual({ status: 403, batches: [], events: 0 });
});

test("a press with other apps than the page named sends nothing", async () => {
  expect(
    await press({ "Sec-Fetch-Site": "same-origin" }, [randomUUID()]),
  ).toEqual({ status: 409, batches: [], events: 0 });
});
