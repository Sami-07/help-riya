// THROWAWAY PROTOTYPE for ticket 25. Never merged. Not the product.
// The program that sends events on. It runs as its own process so a case can kill it mid-delivery.

import { randomUUID } from 'node:crypto'
import { PrismaPg } from '@prisma/adapter-pg'
import pg from 'pg'
import { fromPrisma, PgBoss, type Job } from 'pg-boss'
import {
  BOSS_SCHEMA, CHECK_FOR_EXPIRED_EVERY_SECONDS, DELIVERIES, PAUSE_AT_FAILURES_IN_A_ROW, PER_APP_LIMIT,
  TOTAL_LIMIT, WORKER_BOSS_POOL, WORKER_PRISMA_POOL, requireEnv, used,
} from './config.ts'
import { PrismaClient } from './generated/client.ts'
import { lockPair, pausePair, priorityOf, queueDeliveries, resumePair, scheduleTest, type DeliveryJob, type TestJob } from './rules.ts'

const NO_REPLY_RECORDED = 'No reply recorded. Our worker restarted. Sent again.'

// Session mode, port 5432, as Supabase says for a long-running process.
const pool = new pg.Pool({ connectionString: requireEnv('DIRECT_URL'), max: WORKER_PRISMA_POOL })
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) })
const boss = new PgBoss({
  connectionString: requireEnv('DIRECT_URL'),
  schema: BOSS_SCHEMA,
  max: WORKER_BOSS_POOL,
  superviseIntervalSeconds: CHECK_FOR_EXPIRED_EVERY_SECONDS,
  monitorIntervalSeconds: CHECK_FOR_EXPIRED_EVERY_SECONDS,
})
boss.on('error', (error) => console.error('pg-boss error:', error))
boss.on('warning', (warning) => console.error('pg-boss warning:', warning.message))

const transaction = { maxWait: 30_000, timeout: 30_000 }

type Reply = { ok: boolean; statusCode: number | null; note: string | null }

async function post(url: string, eventId: string, tryId: string): Promise<Reply> {
  try {
    const reply = await fetch(url, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(used.timeoutMs),
      headers: { 'content-type': 'application/json', 'x-event-id': eventId, 'x-try-id': tryId },
      body: JSON.stringify({ eventId }),
    })
    await reply.body?.cancel()
    return { ok: reply.status >= 200 && reply.status <= 299, statusCode: reply.status, note: null }
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError'
    return { ok: false, statusCode: null, note: timedOut ? 'no reply in time' : String(error) }
  }
}

async function deliver(job: Job<DeliveryJob>) {
  const { deliveryId, pairId } = job.data

  const started = await prisma.$transaction(async (tx) => {
    const pair = await lockPair(tx, pairId)
    const delivery = await tx.delivery.findUniqueOrThrow({
      where: { id: deliveryId },
      include: { tries: { where: { outcome: null }, select: { id: true } } },
    })
    if (delivery.state !== 'waiting' || delivery.jobId !== job.id) return null

    if (pair.state === 'paused' || pair.handPaused) {
      await tx.delivery.update({ where: { id: deliveryId }, data: { jobId: null } })
      return null
    }

    // A try with no outcome can only be left by a worker that stopped after sending. It counts as one of the 5.
    if (delivery.tries.length > 0) {
      await tx.try.updateMany({
        where: { id: { in: delivery.tries.map((t) => t.id) } },
        data: { outcome: 'no_reply_recorded', finishedAt: new Date(), note: NO_REPLY_RECORDED },
      })
      if (delivery.triesLeft === 0) {
        await tx.delivery.update({ where: { id: deliveryId }, data: { state: 'stuck', jobId: null } })
        return null
      }
    }

    await tx.delivery.update({ where: { id: deliveryId }, data: { triesLeft: { decrement: 1 } } })
    const attempt = await tx.try.create({
      data: { deliveryId, kind: 'normal', afterResend: delivery.resends, pauseNumber: pair.pauseNumber, startedAt: new Date() },
    })
    return { tryId: attempt.id, url: pair.url, eventId: delivery.eventId, seq: delivery.seq, pauseNumber: pair.pauseNumber }
  }, transaction)

  if (!started) return

  const reply = await post(started.url, started.eventId, started.tryId)

  await prisma.$transaction(async (tx) => {
    const pair = await lockPair(tx, pairId)
    const recorded = await tx.try.updateMany({
      where: { id: started.tryId, outcome: null },
      data: { outcome: reply.ok ? 'success' : 'failure', finishedAt: new Date(), statusCode: reply.statusCode, note: reply.note },
    })
    // A newer attempt has already written this try off, so this reply changes nothing.
    if (recorded.count === 0) return

    await boss.complete(DELIVERIES, job, null, { db: fromPrisma(tx) })

    // A reply that arrives after the pair was paused is recorded on its try and changes nothing about the pair.
    const late = pair.pauseNumber !== started.pauseNumber

    if (reply.ok) {
      await tx.delivery.update({ where: { id: deliveryId }, data: { state: 'delivered', jobId: null } })
      if (!late) await tx.pair.update({ where: { id: pairId }, data: { failuresInARow: 0 } })
      return
    }

    if (late) {
      if (pair.state === 'sending' && !pair.handPaused) {
        await queueDeliveries(tx, boss, [{ id: deliveryId, seq: started.seq, pairId, appId: pair.appId }])
      } else {
        await tx.delivery.update({ where: { id: deliveryId }, data: { jobId: null } })
      }
      return
    }

    const failuresInARow = pair.failuresInARow + 1
    if (failuresInARow >= PAUSE_AT_FAILURES_IN_A_ROW) {
      await tx.delivery.update({ where: { id: deliveryId }, data: { jobId: null } })
      await pausePair(tx, boss, pair, failuresInARow)
      return
    }
    await tx.pair.update({ where: { id: pairId }, data: { failuresInARow } })

    const delivery = await tx.delivery.findUniqueOrThrow({ where: { id: deliveryId }, select: { triesLeft: true } })
    const gap = used.retryGapsSeconds[used.retryGapsSeconds.length - delivery.triesLeft]
    if (delivery.triesLeft === 0 || gap === undefined) {
      await tx.delivery.update({ where: { id: deliveryId }, data: { state: 'stuck', jobId: null } })
      return
    }
    const retryJobId = randomUUID()
    await tx.delivery.update({ where: { id: deliveryId }, data: { jobId: retryJobId } })
    await boss.send(DELIVERIES, { deliveryId, pairId } satisfies DeliveryJob, {
      id: retryJobId,
      group: { id: pair.appId },
      priority: priorityOf(started.seq),
      startAfter: gap,
      db: fromPrisma(tx),
    })
  }, transaction)
}

async function test(job: Job<TestJob>) {
  const pairId = job.data.testPairId

  const started = await prisma.$transaction(async (tx) => {
    const pair = await lockPair(tx, pairId)
    if (pair.state !== 'paused' || pair.handPaused || pair.testJobId !== job.id || !pair.pausedAt) return null

    // A test with no outcome can only be left by a worker that stopped after sending it.
    await tx.try.updateMany({
      where: { kind: 'test', outcome: null, delivery: { pairId } },
      data: { outcome: 'no_reply_recorded', finishedAt: new Date(), note: NO_REPLY_RECORDED },
    })

    if (Date.now() - pair.pausedAt.getTime() > used.stopTestingAfterSeconds * 1000) {
      await tx.pair.update({ where: { id: pairId }, data: { testJobId: null, testingStoppedAt: new Date() } })
      return null
    }

    // One held event, a different one each time, going round the list.
    const held = { pairId, state: 'waiting' as const, tries: { none: { outcome: null } } }
    const next =
      (await tx.delivery.findFirst({ where: { ...held, seq: { gt: pair.lastTestedSeq } }, orderBy: { seq: 'asc' } })) ??
      (await tx.delivery.findFirst({ where: held, orderBy: { seq: 'asc' } }))
    if (!next) {
      await scheduleTest(tx, boss, pair, used.testEverySeconds)
      return null
    }

    await tx.pair.update({ where: { id: pairId }, data: { lastTestedSeq: next.seq } })
    const attempt = await tx.try.create({
      data: { deliveryId: next.id, kind: 'test', afterResend: next.resends, pauseNumber: pair.pauseNumber, startedAt: new Date() },
    })
    return { tryId: attempt.id, deliveryId: next.id, url: pair.url, eventId: next.eventId, pauseNumber: pair.pauseNumber }
  }, transaction)

  if (!started) return

  const reply = await post(started.url, started.eventId, started.tryId)

  await prisma.$transaction(async (tx) => {
    const pair = await lockPair(tx, pairId)
    const recorded = await tx.try.updateMany({
      where: { id: started.tryId, outcome: null },
      data: { outcome: reply.ok ? 'success' : 'failure', finishedAt: new Date(), statusCode: reply.statusCode, note: reply.note },
    })
    if (recorded.count === 0) return

    await boss.complete(DELIVERIES, job, null, { db: fromPrisma(tx) })
    if (reply.ok) {
      await tx.delivery.update({ where: { id: started.deliveryId }, data: { state: 'delivered', jobId: null } })
    }

    const stillThisPause = pair.state === 'paused' && !pair.handPaused && pair.pauseNumber === started.pauseNumber
    if (!stillThisPause || !pair.pausedAt) return

    if (reply.ok) {
      await resumePair(tx, boss, pair)
      return
    }
    const pausedForSeconds = (Date.now() - pair.pausedAt.getTime()) / 1000
    await scheduleTest(tx, boss, pair, pausedForSeconds < used.testLaterAfterSeconds ? used.testEverySeconds : used.testEveryLaterSeconds)
  }, transaction)
}

await boss.start()

await boss.work<DeliveryJob | TestJob>(
  DELIVERIES,
  { localConcurrency: TOTAL_LIMIT, localGroupConcurrency: PER_APP_LIMIT, pollingIntervalSeconds: 1, burstWhenBatchFull: true },
  async ([job]) => {
    if (!job) return
    if ('testPairId' in job.data) await test({ ...job, data: job.data })
    else await deliver({ ...job, data: job.data })
  },
)

// Reports the most database connections held at once, for the connection count case.
let mostPrisma = 0
let mostBoss = 0
setInterval(() => {
  const bossNow = boss.getDb().poolCounts?.()?.total ?? 0
  if (pool.totalCount > mostPrisma || bossNow > mostBoss) {
    mostPrisma = Math.max(mostPrisma, pool.totalCount)
    mostBoss = Math.max(mostBoss, bossNow)
    console.log(`CONNECTIONS ${JSON.stringify({ prisma: mostPrisma, boss: mostBoss })}`)
  }
}, 200)

process.on('message', (message) => {
  if (message !== 'stop') return
  // Not awaited: the process exits when the stop is done.
  void (async () => {
    await boss.stop({ graceful: true, timeout: 30_000 })
    await prisma.$disconnect()
    await pool.end()
    process.exit(0)
  })()
})

console.log('WORKER READY')
