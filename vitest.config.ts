import { defaultExclude, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude: [...defaultExclude, ".claude/**"],
    globalSetup: "tests/create-database.ts",
    fileParallelism: false,
    testTimeout: 15_000,
  },
});
