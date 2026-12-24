// THROWAWAY PROTOTYPE for ticket 25. Never merged. Not the product.
// Our tables are the record. A pg-boss job is only a reminder to look at one delivery or one paused pair.
// Every function here runs inside one Prisma transaction, and every pg-boss call joins it through `db`.

import { randomUUID } from 'node:crypto'
import { fromPrisma, type PgBoss } from 'pg-boss'
import type { Prisma, PrismaClient } from './generated/client.ts'
import { DELIVERIES, TRIES_PER_EVENT, used } from './config.ts'

export type Tx = Prisma.TransactionClient

export type DeliveryJob = { deliveryId: string; pairId: string }
export type TestJob = { testPairId: string }

export type LockedPair = {
  id: string
  sender: string
  appId: string
  url: string
  state: 'sending' | 'paused'
  failuresInARow: number
  handPaused: boolean
  pausedAt: Date | null
  pauseNumber: number
  testJobId: string | null
  lastTestedSeq: number
}

// Everything that changes a pair takes this lock first, so tries, pauses and Riya's controls happen one at a time per pair.
// "No key" matters: a plain FOR UPDATE would also block the receiver, whose new delivery row points at the pair.
export async function lockPair(tx: Tx, pairId: string): Promise<LockedPair> {
  const rows = await tx.$queryRaw<LockedPair[]>`
    select p.id, p.sender, p."appId", a.url, p.state::text as state, p."failuresInARow", p."handPaused",
           p."pausedAt", p."pauseNumber", p."testJobId", p."lastTestedSeq"
    from prototype_wipe_me."Pair" p join prototype_wipe_me."App" a on a.id = p."appId"
    where p.id = ${pairId}
    for no key update of p`
  const pair = rows[0]
  if (!pair) throw new Error(`no pair ${pairId}`)
  return pair
}

// pg-boss picks the highest priority first, then the oldest job. Jobs made in one step share a creation time,
// so the delivery's arrival number is the priority: an older delivery always goes first.
export const priorityOf = (seq: number) => -seq
const TEST_PRIORITY = 1

// Gives each delivery one job and a fresh 5 tries.
export async function queueDeliveries(tx: Tx, boss: PgBoss, deliveries: { id: string; seq: number; pairId: string; appId: string }[]) {
  if (deliveries.length === 0) return
  const jobs = deliveries.map((d) => ({
    id: randomUUID(),
    data: { deliveryId: d.id, pairId: d.pairId } satisfies DeliveryJob,
    group: { id: d.appId },
    priority: priorityOf(d.seq),
  }))
  await tx.$executeRaw`
    update prototype_wipe_me."Delivery" d set "jobId" = j.job_id, "triesLeft" = ${TRIES_PER_EVENT}
    from unnest(${deliveries.map((d) => d.id)}::text[], ${jobs.map((j) => j.id)}::text[]) as j(delivery_id, job_id)
    where d.id = j.delivery_id`
  await boss.insert(DELIVERIES, jobs, { db: fromPrisma(tx) })
}

// The receiver's one step: the event, one delivery per app, and one job per delivery.
// It never reads whether a pair is paused. The worker holds the delivery if it is.
export async function saveEvent(tx: Tx, boss: PgBoss, event: { id: string; sender: string; payload: Prisma.InputJsonObject }) {
  await tx.event.create({ data: event })
  const pairs = await tx.pair.findMany({ where: { sender: event.sender }, select: { id: true, appId: true } })
  const appOf = new Map(pairs.map((pair) => [pair.id, pair.appId]))
  const created = await tx.delivery.createManyAndReturn({
    data: pairs.map((pair) => ({ eventId: event.id, pairId: pair.id })),
    select: { id: true, seq: true, pairId: true },
  })
  await queueDeliveries(tx, boss, created.map((d) => ({ ...d, appId: appOf.get(d.pairId) ?? '' })))
}

// Every waiting delivery of the pair loses its job, except one that has a request in the air right now.
async function dropJobsOfWaiting(tx: Tx, boss: PgBoss, pairId: string) {
  const dropped = await tx.$queryRaw<{ jobId: string }[]>`
    with held as (
      select d.id, d."jobId" from prototype_wipe_me."Delivery" d
      where d."pairId" = ${pairId} and d.state = 'waiting' and d."jobId" is not null
        and not exists (select 1 from prototype_wipe_me."Try" t where t."deliveryId" = d.id and t.outcome is null)
      for update of d
    )
    update prototype_wipe_me."Delivery" d set "jobId" = null from held where d.id = held.id
    returning held."jobId"`
  if (dropped.length > 0) {
    await boss.deleteJob(DELIVERIES, dropped.map((d) => d.jobId), { db: fromPrisma(tx) })
  }
}

export async function scheduleTest(tx: Tx, boss: PgBoss, pair: LockedPair, afterSeconds: number) {
  const jobId = randomUUID()
  await tx.pair.update({ where: { id: pair.id }, data: { testJobId: jobId } })
  await boss.send(DELIVERIES, { testPairId: pair.id } satisfies TestJob, {
    id: jobId,
    group: { id: pair.appId },
    priority: TEST_PRIORITY,
    startAfter: afterSeconds,
    db: fromPrisma(tx),
  })
}

export async function pausePair(tx: Tx, boss: PgBoss, pair: LockedPair, failuresInARow: number) {
  await tx.pair.update({
    where: { id: pair.id },
    data: { state: 'paused', failuresInARow, pausedAt: new Date(), pauseNumber: { increment: 1 }, lastTestedSeq: 0, testingStoppedAt: null },
  })
  await dropJobsOfWaiting(tx, boss, pair.id)
  await scheduleTest(tx, boss, pair, used.testEverySeconds)
}

export async function resumePair(tx: Tx, boss: PgBoss, pair: LockedPair) {
  await tx.pair.update({
    where: { id: pair.id },
    data: { state: 'sending', failuresInARow: 0, handPaused: false, pausedAt: null, testJobId: null, testingStoppedAt: null },
  })
  const held = await tx.delivery.findMany({
    where: { pairId: pair.id, state: 'waiting', jobId: null },
    select: { id: true, seq: true },
  })
  await queueDeliveries(tx, boss, held.map((d) => ({ ...d, pairId: pair.id, appId: pair.appId })))
}

async function lockPairs(tx: Tx, where: Prisma.PairWhereInput) {
  const ids = await tx.pair.findMany({ where, orderBy: { id: 'asc' }, select: { id: true } })
  const pairs: LockedPair[] = []
  for (const { id } of ids) pairs.push(await lockPair(tx, id))
  return pairs
}

const controlTransaction = { maxWait: 30_000, timeout: 60_000 }

// Riya's re-send, for one delivery or hundreds.
export async function resend(prisma: PrismaClient, boss: PgBoss, deliveryIds: string[]) {
  await prisma.$transaction(async (tx) => {
    const pairs = await lockPairs(tx, { deliveries: { some: { id: { in: deliveryIds } } } })
    const again = await tx.delivery.updateManyAndReturn({
      where: { id: { in: deliveryIds }, state: { in: ['delivered', 'stuck'] } },
      data: { state: 'waiting', resends: { increment: 1 }, jobId: null },
      select: { id: true, pairId: true, seq: true },
    })
    const sendingNow = new Map(pairs.filter((p) => p.state === 'sending' && !p.handPaused).map((p) => [p.id, p]))
    const toQueue = again.flatMap((d) => {
      const pair = sendingNow.get(d.pairId)
      return pair ? [{ ...d, appId: pair.appId }] : []
    })
    await queueDeliveries(tx, boss, toQueue)
  }, controlTransaction)
}

// Riya's pause for one app. It covers every sender going to that app and stops tests too.
export async function handPause(prisma: PrismaClient, boss: PgBoss, appId: string) {
  await prisma.$transaction(async (tx) => {
    for (const pair of await lockPairs(tx, { appId })) {
      await tx.pair.update({ where: { id: pair.id }, data: { handPaused: true, pauseNumber: { increment: 1 }, testJobId: null } })
      await dropJobsOfWaiting(tx, boss, pair.id)
      if (pair.testJobId) await boss.deleteJob(DELIVERIES, pair.testJobId, { db: fromPrisma(tx) })
    }
  }, controlTransaction)
}

// Riya's resume. Every pair of the app goes back to sending, also one we had paused ourselves.
export async function handResume(prisma: PrismaClient, boss: PgBoss, appId: string) {
  await prisma.$transaction(async (tx) => {
    for (const pair of await lockPairs(tx, { appId })) {
      if (pair.testJobId) await boss.deleteJob(DELIVERIES, pair.testJobId, { db: fromPrisma(tx) })
      await resumePair(tx, boss, pair)
    }
  }, controlTransaction)
}

// "Try now" on a paused pair: the next test goes out at once.
export async function tryNow(prisma: PrismaClient, boss: PgBoss, pairId: string) {
  await prisma.$transaction(async (tx) => {
    const pair = await lockPair(tx, pairId)
    if (pair.state !== 'paused' || pair.handPaused) return
    const testInTheAir = await tx.try.count({ where: { kind: 'test', outcome: null, delivery: { pairId } } })
    if (testInTheAir > 0) return
    if (pair.testJobId) await boss.deleteJob(DELIVERIES, pair.testJobId, { db: fromPrisma(tx) })
    await scheduleTest(tx, boss, pair, 0)
  }, controlTransaction)
}
