// THROWAWAY PROTOTYPE for ticket 25. Never merged. Not the product.

export const OUR_SCHEMA = 'prototype_wipe_me'
export const BOSS_SCHEMA = 'prototype_wipe_me_pgboss'

// One queue for everything the worker sends, so the limits per app and in total also cover tests.
export const DELIVERIES = 'deliveries'

export const APPS_PORT = 4725

export const TRIES_PER_EVENT = 5
export const PAUSE_AT_FAILURES_IN_A_ROW = 3

// The decided values, next to the shortened ones this prototype runs with.
export const real = {
  timeoutMs: 10_000,
  retryGapsSeconds: [10, 60, 300, 1800],
  testEverySeconds: 60,
  testEveryLaterSeconds: 300,
  testLaterAfterSeconds: 1800,
  stopTestingAfterSeconds: 259_200,
}

export const used = {
  timeoutMs: Number(process.env.TIMEOUT_MS ?? 3_000),
  retryGapsSeconds: [3, 6, 9, 12],
  testEverySeconds: 5,
  testEveryLaterSeconds: 10,
  testLaterAfterSeconds: 30,
  stopTestingAfterSeconds: 60,
}

// Not shortened, so the time to notice a dead worker is measured as it would be in the product.
export const JOB_EXPIRES_AFTER_SECONDS = 20
export const CHECK_FOR_EXPIRED_EVERY_SECONDS = 5

export const TOTAL_LIMIT = Number(process.env.TOTAL_LIMIT ?? 10)
export const PER_APP_LIMIT = Number(process.env.PER_APP_LIMIT ?? 2)

export const WORKER_PRISMA_POOL = 6
export const WORKER_BOSS_POOL = 4

export function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set`)
  return value
}
