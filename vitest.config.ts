import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globalSetup: 'tests/create-database.ts',
    fileParallelism: false,
    testTimeout: 15_000,
  },
})
