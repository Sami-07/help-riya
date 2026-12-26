import type { countResendable, countTicked, Selection } from "database/resend";
import { expect, test, vi } from "vitest";
import { apps, runWorker, sendTo, until } from "./event-path.ts";

const login = vi.hoisted(() => ({ accountId: "" }));

// Clerk signs in only with its own servers. Everything after the sign-in is real.
vi.mock("../dashboard/lib/account.ts", async () => {
  const { pool, prisma } = await import("./event-path.ts");
  const { openQueue } = await import("database/open-queue");
  return {
    savePrisma: prisma,
    prismaFor: () => prisma,
    queue: openQueue(pool, "pgboss"),
    getAccountToSave: () => ({ id: login.accountId }),
  };
});
// Next renews its pages only inside a request of its own.
vi.mock("../dashboard/node_modules/next/cache.js", () => ({
  revalidatePath: vi.fn(),
}));

// Not a plain import: the types of the dashboard are checked with its own settings, not with those of the tests.
const actions = await vi.importActual<{
  countResendable: (
    selected: Selection,
  ) => Promise<Awaited<ReturnType<typeof countResendable>> | string>;
  countTicked: (
    selected: Selection,
  ) => Promise<Awaited<ReturnType<typeof countTicked>> | string>;
  resendCounted: (questionId: string) => Promise<number>;
  cancelResend: (questionId: string) => Promise<void>;
  resendDelivery: (deliveryId: string) => Promise<boolean>;
}>("../dashboard/lib/actions.ts");

const ask = async (selected: Selection) => {
  const question = await actions.countResendable(selected);
  if (typeof question === "string") throw new Error(question);
  return question;
};

/** An account whose events are all Delivered, with its owner signed in. */
async function deliverTo(numberOfApps: number, events: number) {
  const played = Array.from({ length: numberOfApps }, () => apps.add());
  const owner = await sendTo(played.map(({ url }) => url));
  login.accountId = owner.accountId;
  await runWorker();
  for (let sent = 0; sent < events; sent += 20)
    await Promise.all(
      Array.from({ length: Math.min(20, events - sent) }, () => owner.post()),
    );
  await owner.finished(60_000);
  return { ...owner, played };
}

test("one press re-sends 400 deliveries, each app gets each event exactly once more, and a second press sends nothing", async () => {
  const { played, finished } = await deliverTo(4, 100);
  expect(await actions.countTicked({ filters: {} })).toMatchObject({
    ticked: 100,
    toAnyApp: 100,
  });
  const { id, apps: counted } = await ask({ filters: {} });
  expect(counted.map(({ count }) => count)).toEqual([100, 100, 100, 100]);

  const both = await Promise.all([
    actions.resendCounted(id),
    actions.resendCounted(id),
  ]);
  expect(both.toSorted((one, other) => one - other)).toEqual([0, 400]);
  await until(
    () => played.every(({ requests }) => requests.length >= 200),
    60_000,
  );
  await finished();
  expect(await actions.resendCounted(id)).toBe(0);
  await finished();
  for (const { requests } of played) {
    const times = new Map<string, number>();
    for (const { eventId } of requests)
      times.set(eventId, (times.get(eventId) ?? 0) + 1);
    expect(times.size).toBe(100);
    expect(new Set(times.values())).toEqual(new Set([2]));
  }
}, 150_000);

test("the button of one delivery sends it again once, and only for its own account", async () => {
  const { accountId, played, onlyDelivery, finished } = await deliverTo(1, 1);
  const { id } = (await onlyDelivery()).delivery;
  const { accountId: other } = await sendTo([]);
  login.accountId = other;
  expect(await actions.resendDelivery(id)).toBe(false);
  login.accountId = accountId;
  const both = await Promise.all([
    actions.resendDelivery(id),
    actions.resendDelivery(id),
  ]);
  expect(both.toSorted()).toEqual([false, true]);
  await finished();
  expect(played[0]?.requests).toHaveLength(2);
  await expect(actions.resendDelivery("not an ID")).rejects.toThrow();
});

test("a cancelled question can no longer be pressed", async () => {
  const { played } = await deliverTo(1, 1);
  const { id } = await ask({ filters: {} });
  await actions.cancelResend(id);
  await expect(actions.resendCounted(id)).rejects.toThrow();
  expect(played[0]?.requests).toHaveLength(1);
});
