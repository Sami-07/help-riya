import { fork } from "node:child_process";
import { once } from "node:events";
import type { rules } from "database/rules";
import { PLAYED_API_KEY } from "./play-resend.ts";

// Nothing listens there. No test may ever reach the real Resend.
export const NO_RESEND = "http://127.0.0.1:9";

/** Runs the worker as its own process, with some of the numbers of the rules changed. */
export async function startWorker(
  databaseUrl: string,
  changedRules: Partial<typeof rules> = {},
  resendUrl = NO_RESEND,
) {
  const child = fork(new URL("./worker-process.ts", import.meta.url), {
    env: {
      ...process.env,
      DIRECT_URL: databaseUrl,
      RESEND_BASE_URL: resendUrl,
      RESEND_API_KEY: PLAYED_API_KEY,
      DASHBOARD_URL: "https://catchup.test",
      CHANGED_RULES: JSON.stringify(changedRules),
    },
    execArgv: [],
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let output = "";
  child.stderr?.on("data", (data: Buffer) => (output += data.toString()));
  const exited = once(child, "exit").then(([code]: unknown[]) => code);
  await new Promise<void>((resolve, reject) => {
    child.stdout?.on("data", (data: Buffer) => {
      if (data.includes("The worker is running")) resolve();
    });
    void exited.then(() => {
      reject(new Error(`The worker did not start: ${output}`));
    });
  });

  const signalStop = () => {
    if (process.platform === "win32") child.send("SIGTERM");
    else child.kill("SIGTERM");
  };
  return {
    /** The exit code, once the process has ended. */
    exited,
    errors: () => output,
    signalStop,
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) signalStop();
      await exited;
    },
    kill: async () => {
      child.kill("SIGKILL");
      await exited;
    },
  };
}
