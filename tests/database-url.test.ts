import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { createReceiver } from "receiver/receive";
import { expect, test } from "vitest";

// The # should have been written as %23, so this is not a URL.
const mistyped = "postgresql://postgres.ref:pa#ss-SECRET@127.0.0.1:1/postgres";
const root = join(import.meta.dirname, "..");

test.each([
  ["the worker", "worker", ["main.ts"]],
  ["the script that creates the queue", "database", ["create-queue.ts"]],
  [
    "Prisma's command line",
    "database",
    ["node_modules/prisma/build/index.js", "migrate", "deploy"],
  ],
])("%s does not print a mistyped database URL", (_, folder, args) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, args, {
    cwd: join(root, folder),
    env: { ...process.env, DIRECT_URL: mistyped, DO_NOT_TRACK: "1" },
    encoding: "utf8",
  });
  expect(status).not.toBe(0);
  expect(stdout + stderr).toContain("The database URL is not a valid URL");
  expect(stdout + stderr).not.toContain("SECRET");
});

test("the receiver does not repeat a mistyped database URL", () => {
  expect(() => createReceiver(mistyped)).toThrow(
    new Error("The database URL is not a valid URL"),
  );
});
