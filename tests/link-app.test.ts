import { findRepositories } from "database/merge";
import type { ReactNode } from "react";
import { expect, test, vi } from "vitest";
import { apps, prisma, runWorker, sendTo, until } from "./event-path.ts";

const login = vi.hoisted(() => ({ accountId: "" }));

// Clerk signs in only with its own servers. Everything after the sign-in is real.
vi.mock("../dashboard/lib/account.ts", async () => {
  const { prisma } = await import("./event-path.ts");
  const { findSendersAndApps } = await import("database/account");
  return {
    prisma,
    savePrisma: prisma,
    getAccount: () => ({ id: login.accountId, timeZone: null }),
    getAccountToSave: () => ({ id: login.accountId }),
    getSendersAndApps: () => findSendersAndApps(prisma, login.accountId),
  };
});
// Next renews its pages only inside a request of its own.
const { revalidatePath } = vi.hoisted(() => ({ revalidatePath: vi.fn() }));
vi.mock("../dashboard/node_modules/next/cache.js", () => ({ revalidatePath }));

// The list opens only in a browser. What the picker puts in it is real.
vi.mock("../dashboard/components/ui/select.tsx", async (importActual) => ({
  ...(await importActual<object>()),
  SelectContent: ({ children }: { children: ReactNode }) => children,
  SelectItem: () => null,
}));

// Not plain imports: the types of the dashboard are checked with its own settings, not with those of the tests.
const { linkApp } = await vi.importActual<{
  linkApp: (appId: string, repositoryId: string | null) => Promise<void>;
}>("../dashboard/lib/actions.ts");
const { renderToReadableStream } = await vi.importActual<{
  renderToReadableStream: (page: ReactNode) => Promise<ReadableStream>;
}>("../dashboard/node_modules/react-dom/server.js");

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

test("an empty picker asks for GitHub only while it is not a sender, in the settings and at a failing app", async () => {
  const app = apps.add();
  app.switch = "failing";
  const { accountId, post, addPoster, routeTo } = await sendTo([app.url]);
  login.accountId = accountId;
  const { appId } = await routeTo(app.url);
  await runWorker();
  for (let sent = 0; sent < 3; sent += 1) await post();
  await until(async () => (await routeTo(app.url)).state === "paused");

  const { default: AppPage } = await vi.importActual<{
    default: (props: {
      params: Promise<{ id: string }>;
      searchParams: Promise<Record<string, string>>;
    }) => Promise<ReactNode>;
  }>("../dashboard/app/(dashboard)/apps/[id]/page.tsx");
  const read = async () => {
    const page = await AppPage({
      params: Promise.resolve({ id: appId }),
      searchParams: Promise.resolve({}),
    });
    const html = await new Response(await renderToReadableStream(page)).text();
    expect(html).toContain("Link this app to its code");
    expect(html).toContain("Code for this app lives in");
    return html.match(/(?:Nothing to pick|No repository) yet[^<]*/g);
  };

  const withoutGitHub = await read();
  const postFromGitHub = await addPoster("github");
  const beforeItsFirstEvent = await read();
  await postFromGitHub(
    JSON.stringify({
      repository: { full_name: "riya-shop/orders", default_branch: "main" },
    }),
    { "X-GitHub-Event": "ping" },
  );
  const afterIt = await read();

  const addGitHub =
    "Nothing to pick yet. Add GitHub as a sender, and each repository shows here from its first event.";
  const noEvent =
    "No repository yet. Each one shows here from its first GitHub event.";
  expect({ withoutGitHub, beforeItsFirstEvent, afterIt }).toEqual({
    withoutGitHub: [addGitHub, addGitHub],
    beforeItsFirstEvent: [noEvent, noEvent],
    afterIt: null,
  });
});
