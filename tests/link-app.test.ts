import { findRepositories } from "database/merge";
import { expect, test, vi } from "vitest";
import { apps, prisma, sendTo } from "./event-path.ts";

const login = vi.hoisted(() => ({ accountId: "" }));

// Clerk signs in only with its own servers. Everything after the sign-in is real.
vi.mock("../dashboard/lib/account.ts", async () => {
  const { prisma } = await import("./event-path.ts");
  return {
    savePrisma: prisma,
    getAccountToSave: () => ({ id: login.accountId }),
  };
});
// Next renews its pages only inside a request of its own.
const { revalidatePath } = vi.hoisted(() => ({ revalidatePath: vi.fn() }));
vi.mock("../dashboard/node_modules/next/cache.js", () => ({ revalidatePath }));

// Not a plain import: the types of the dashboard are checked with its own settings, not with those of the tests.
const { linkApp } = await vi.importActual<{
  linkApp: (appId: string, repositoryId: string | null) => Promise<void>;
}>("../dashboard/lib/actions.ts");

/** An account with one app and one repository that GitHub has told us about. */
async function openAccount() {
  const { accountId, post } = await sendTo([apps.add().url], "github");
  const body = JSON.stringify({
    repository: { full_name: "riya-shop/orders", default_branch: "main" },
  });
  await post(body, { "X-GitHub-Event": "ping" });
  const [repository] = await findRepositories(prisma, accountId);
  const app = await prisma.app.findFirstOrThrow({ where: { accountId } });
  if (!repository) throw new Error("There is no repository");
  return { accountId, appId: app.id, repositoryId: repository.id };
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
