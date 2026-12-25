import { vi } from "vitest";
import { prisma, resend } from "./event-path.ts";
import { PLAYED_API_KEY } from "./play-resend.ts";

/** Runs something while the clock of this process stands at another time. */
export async function at<Result>(time: number, run: () => Promise<Result>) {
  vi.useFakeTimers({ toFake: ["Date"], now: time });
  try {
    return await run();
  } finally {
    vi.useRealTimers();
  }
}

/** The worker's own look for due messages at this time. The played Resend gets the emails. */
export async function lookForMessagesAt(time: number) {
  vi.stubEnv("RESEND_API_KEY", PLAYED_API_KEY);
  vi.stubEnv("RESEND_BASE_URL", resend.url);
  vi.stubEnv("DASHBOARD_URL", "https://catchup.test");
  // It reads these when it is loaded.
  const { lookForMessages } = await import("worker/messages");
  await at(time, () => lookForMessages(prisma));
}
