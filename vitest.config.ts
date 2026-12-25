import { defaultExclude, defineConfig } from "vitest/config";

export default defineConfig({
  // As in dashboard/tsconfig.json.
  resolve: { alias: { "@": `${import.meta.dirname}/dashboard` } },
  test: {
    exclude: [...defaultExclude, ".claude/**"],
    globalSetup: "tests/create-database.ts",
    // The apps that the tests play run on this machine.
    env: { SEND_TO_PRIVATE_ADDRESSES: "true" },
    fileParallelism: false,
    testTimeout: 15_000,
  },
});
