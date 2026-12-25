import { randomUUID } from "node:crypto";
import { addApp, createAccount } from "database/account";
import { expect, test, vi } from "vitest";
import { prisma } from "./event-path.ts";

const login = vi.hoisted(() => ({ accountId: "" }));

// Clerk signs in only with its own servers. Everything after the sign-in is real.
vi.mock("../dashboard/lib/account.ts", async () => {
  const { prisma } = await import("./event-path.ts");
  return { prisma, getAccount: () => ({ id: login.accountId }) };
});
// Next renews its pages only inside a request of its own.
const { revalidatePath } = vi.hoisted(() => ({ revalidatePath: vi.fn() }));
vi.mock("../dashboard/node_modules/next/cache.js", () => ({ revalidatePath }));

// Not a plain import: the types of the dashboard are checked with its own settings, not with those of the tests.
const { linkApp } = await vi.importActual<{
  linkApp: (appId: string, repositoryId: string | null) => Promise<void>;
}>("../dashboard/lib/actions.ts");

async function openAccount() {
  const { id: accountId } = await createAccount(prisma, {
    clerkUserId: `user_${randomUUID()}`,
    email: "riya@shop.in",
    hasRealInbox: true,
  });
  const { id: appId } = await addApp(prisma, {
    accountId,
    name: "Orders app",
    url: "https://orders.example/webhooks",
  });
  const now = new Date();
  const { id: repositoryId } = await prisma.repository.create({
    data: {
      accountId,
      githubId: 1,
      fullName: "riya-shop/orders",
      mainBranch: "main",
      namedAt: now,
      firstSeenAt: now,
    },
  });
  return { accountId, appId, repositoryId };
}

test("a pick links the app of whoever is signed in to one of her repositories, and None removes the link", async () => {
  const riya = await openAccount();
  const other = await openAccount();
  const linked = async () =>
    (
      await prisma.app.findUniqueOrThrow({
        where: { id: riya.appId },
        select: { repositoryId: true },
      })
    ).repositoryId;

  login.accountId = riya.accountId;
  await linkApp(riya.appId, riya.repositoryId);
  expect(await linked()).toBe(riya.repositoryId);
  // The pages show it at once.
  expect(revalidatePath).toHaveBeenLastCalledWith("/", "layout");
  await expect(linkApp(riya.appId, other.repositoryId)).rejects.toThrow();
  await expect(linkApp(riya.appId, "riya-shop/orders")).rejects.toThrow();

  login.accountId = other.accountId;
  await expect(linkApp(riya.appId, other.repositoryId)).rejects.toThrow();
  await expect(linkApp(riya.appId, null)).rejects.toThrow();
  expect(await linked()).toBe(riya.repositoryId);

  login.accountId = riya.accountId;
  await linkApp(riya.appId, null);
  expect(await linked()).toBeNull();
});
