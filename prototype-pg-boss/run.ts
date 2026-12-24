// THROWAWAY PROTOTYPE for ticket 25. Never merged. Not the product.
// Plays the cases from the ticket against the real database and prints what the apps received and what the tables say.
// Run: pnpm cases            (all)
//      pnpm cases 4 5        (only these)

import { fork, type ChildProcess } from 'node:child_process'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { PrismaPg } from '@prisma/adapter-pg'
import pg from 'pg'
import { PgBoss } from 'pg-boss'
import { app, appUrl, received, resetApps, server, totals, SLOW_MS, TOO_SLOW_MS, type Mode } from './apps.ts'
import {
  APPS_PORT, BOSS_SCHEMA, CHECK_FOR_EXPIRED_EVERY_SECONDS, DELIVERIES, JOB_EXPIRES_AFTER_SECONDS, PER_APP_LIMIT,
  TOTAL_LIMIT, WORKER_BOSS_POOL, WORKER_PRISMA_POOL, real, requireEnv, used,
} from './config.ts'
import { PrismaClient } from './generated/client.ts'
import { handPause, handResume, resend, saveEvent, tryNow } from './rules.ts'

// The runner plays the receiver and the dashboard, so it connects the way Vercel functions would: port 6543.
const pool = new pg.Pool({ connectionString: requireEnv('DATABASE_URL'), max: 8 })
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) })
const boss = new PgBoss({
  connectionString: requireEnv('DATABASE_URL'),
  schema: BOSS_SCHEMA,
  max: 2,
  supervise: false,
  schedule: false,
  migrate: false,
})
boss.on('error', (error) => console.error('pg-boss error (runner):', error))

mkdirSync('results', { recursive: true })
let logFile = 'results/setup.txt'
function log(line = '') {
  console.log(line)
  appendFileSync(logFile, `${line}\n`)
}

let caseStartedAt = Date.now()
const since = (at: number | Date) => `+${((new Date(at).getTime() - caseStartedAt) / 1000).toFixed(1)}s`
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(what: string, done: () => Promise<boolean> | boolean, timeoutSeconds: number) {
  const deadline = Date.now() + timeoutSeconds * 1000
  while (Date.now() < deadline) {
    if (await done()) return
    await sleep(400)
  }
  throw new Error(`gave up after ${timeoutSeconds}s waiting for: ${what}`)
}

// ---------- the worker process ----------

type Worker = { child: ChildProcess; connections: { prisma: number; boss: number } }
let worker: Worker | null = null
const mostConnections = { prisma: 0, boss: 0 }

async function startWorker(env: Record<string, string> = {}) {
  const child = fork('worker.ts', [], { execArgv: ['--import', 'tsx'], env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
  const started: Worker = { child, connections: { prisma: 0, boss: 0 } }
  let ready = false
  child.stdout?.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().split('\n')) {
      if (line.startsWith('WORKER READY')) ready = true
      else if (line.startsWith('CONNECTIONS ')) {
        const now: { prisma: number; boss: number } = JSON.parse(line.slice('CONNECTIONS '.length))
        started.connections = now
        mostConnections.prisma = Math.max(mostConnections.prisma, now.prisma)
        mostConnections.boss = Math.max(mostConnections.boss, now.boss)
      } else if (line.trim()) log(`  [worker] ${line}`)
    }
  })
  child.stderr?.on('data', (chunk: Buffer) => log(`  [worker error] ${chunk.toString().trim()}`))
  await waitFor('the worker to start', () => ready, 60)
  worker = started
  return started
}

async function stopWorker() {
  if (!worker) return
  const { child, connections } = worker
  worker = null
  if (child.exitCode === null && !child.killed) {
    const exited = new Promise((resolve) => child.once('exit', resolve))
    child.send('stop')
    await exited
  }
  log(`  worker stopped. Most database connections it held: Prisma ${connections.prisma}, pg-boss ${connections.boss}, together ${connections.prisma + connections.boss}`)
}

function killWorker() {
  if (!worker) throw new Error('no worker to kill')
  worker.child.kill('SIGKILL')
  worker = null
}

// ---------- setting up a case ----------

async function reset(modes: Record<string, Mode>, pairs: [sender: string, appId: string][]) {
  await stopWorker()
  await prisma.$executeRawUnsafe(
    'truncate prototype_wipe_me."Try", prototype_wipe_me."Delivery", prototype_wipe_me."Event", prototype_wipe_me."Pair", prototype_wipe_me."App" restart identity cascade',
  )
  await boss.deleteAllJobs(DELIVERIES)
  resetApps(modes)
  await prisma.app.createMany({ data: Object.keys(modes).map((id) => ({ id, url: appUrl(id) })) })
  await prisma.pair.createMany({ data: pairs.map(([sender, appId]) => ({ id: `${sender}->${appId}`, sender, appId })) })
  caseStartedAt = Date.now()
}

const savedAt = new Map<string, number>()
async function send(sender: string, eventIds: string[]) {
  for (const id of eventIds) {
    await prisma.$transaction((tx) => saveEvent(tx, boss, { id, sender, payload: { example: true } }))
    savedAt.set(id, Date.now())
  }
}
const ids = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}-${String(i + 1).padStart(3, '0')}`)

// ---------- reading the state ----------

type JobRow = { id: string; state: string; data: { deliveryId?: string; testPairId?: string }; start_after: Date; retry_count: number }
const LIVE_JOBS = `select id::text, state::text, data, start_after, retry_count from ${BOSS_SCHEMA}.job where name = '${DELIVERIES}' and state in ('created', 'retry', 'active')`
const liveJobs = () => prisma.$queryRawUnsafe<JobRow[]>(LIVE_JOBS)

const pairOf = (id: string) => prisma.pair.findUniqueOrThrow({ where: { id } })
const deliveriesOf = (pairId: string) =>
  prisma.delivery.findMany({ where: { pairId }, orderBy: { seq: 'asc' }, include: { tries: { orderBy: { startedAt: 'asc' } } } })

async function show(title: string, options: { brief?: boolean } = {}) {
  log(`  -- ${title} (${since(Date.now())})`)
  for (const pair of await prisma.pair.findMany({ orderBy: { id: 'asc' } })) {
    log(
      `  pair ${pair.id}: ${pair.state}${pair.handPaused ? ' + paused by hand' : ''}, failures in a row ${pair.failuresInARow}, ` +
        `pause number ${pair.pauseNumber}, test job ${pair.testJobId ? 'yes' : 'no'}${pair.testingStoppedAt ? ', testing stopped' : ''}`,
    )
    const deliveries = await deliveriesOf(pair.id)
    if (options.brief) {
      const count = (wanted: (d: (typeof deliveries)[number]) => boolean) => deliveries.filter(wanted).length
      log(
        `    deliveries: ${deliveries.length} in all, delivered ${count((d) => d.state === 'delivered')}, stuck ${count((d) => d.state === 'stuck')}, ` +
          `waiting with a job ${count((d) => d.state === 'waiting' && d.jobId !== null)}, waiting with no job (held) ${count((d) => d.state === 'waiting' && d.jobId === null)}; ` +
          `tries recorded ${deliveries.reduce((sum, d) => sum + d.tries.length, 0)}`,
      )
      continue
    }
    for (const d of deliveries) {
      const tries = d.tries.map((t) => `${t.kind} ${t.outcome ?? 'IN THE AIR'}${t.statusCode ? ` ${t.statusCode}` : ''}${t.note === 'no reply in time' ? ' (no reply in time)' : ''} ${since(t.startedAt)}`)
      log(`    ${d.eventId}: ${d.state}, job ${d.jobId ? 'yes' : 'no'}, tries left ${d.triesLeft}${d.resends ? `, re-sent ${d.resends}x` : ''} | ${tries.join(' | ') || 'no tries'}`)
    }
  }
  const jobs = await liveJobs()
  const byState = (state: string) => jobs.filter((j) => j.state === state).length
  log(`  pg-boss jobs not finished: ${jobs.length} (waiting ${byState('created')}, to retry ${byState('retry')}, running ${byState('active')}; of them tests ${jobs.filter((j) => j.data.testPairId).length})`)
  if (!options.brief) {
    for (const appId of new Set(received.map((r) => r.appId))) {
      log(`  app ${appId} received: ${received.filter((r) => r.appId === appId).map((r) => `${r.eventId} ${since(r.at)}`).join(', ')}`)
    }
  }
}

// The three checks the ticket asks for after every case.
async function check(): Promise<boolean> {
  // A try is saved before its request is sent, and its outcome is saved after. So requests are read before the
  // tables (each must have a try) and again after (each try with an outcome must have a request).
  const requestsBefore = received.map((r) => r.tryId)
  // One snapshot of both our tables and pg-boss's, so a step the worker commits mid-check cannot look like a mismatch.
  const { tries, jobs, waiting, withJob, pairs } = await prisma.$transaction(
    async (tx) => ({
      tries: await tx.try.findMany({ select: { id: true, outcome: true } }),
      jobs: await tx.$queryRawUnsafe<JobRow[]>(LIVE_JOBS),
      waiting: await tx.delivery.findMany({ where: { state: 'waiting' }, include: { pair: true, tries: { where: { outcome: null } } } }),
      withJob: await tx.delivery.findMany({ where: { jobId: { not: null } } }),
      pairs: await tx.pair.findMany(),
    }),
    { isolationLevel: 'RepeatableRead', maxWait: 30_000, timeout: 30_000 },
  )

  const problems: string[] = []
  const tryIds = new Set(tries.map((t) => t.id))
  const requestTryIds = received.map((r) => r.tryId)
  const requested = new Set(requestTryIds)
  const unmatched = requestsBefore.filter((id) => !tryIds.has(id))
  if (unmatched.length > 0) problems.push(`${unmatched.length} request(s) an app received match no recorded try`)
  if (requested.size !== requestTryIds.length) problems.push('one recorded try was sent more than once')
  const finished = tries.filter((t) => t.outcome !== null)
  const neverSent = finished.filter((t) => !requested.has(t.id))
  if (neverSent.length > 0) problems.push(`${neverSent.length} recorded tries with an outcome match no request an app received`)

  const liveIds = new Set(jobs.map((j) => j.id))
  for (const d of waiting) {
    const held = d.pair.state === 'paused' || d.pair.handPaused
    if (!held && !(d.jobId && liveIds.has(d.jobId))) problems.push(`${d.eventId} is waiting, its pair is sending, and no job will ever send it`)
    if (held && d.jobId && d.tries.length === 0) problems.push(`${d.eventId} is held but still has a job`)
  }

  const deliveryByJob = new Map(withJob.map((d) => [d.jobId, d]))
  const testJobIds = new Set(pairs.map((p) => p.testJobId))
  for (const job of jobs) {
    if (job.data.testPairId) {
      if (!testJobIds.has(job.id)) problems.push(`a test job is left for ${job.data.testPairId} that the pair does not know`)
    } else if (deliveryByJob.get(job.id)?.state !== 'waiting') {
      problems.push(`a job is left that would look at a finished delivery (${job.data.deliveryId})`)
    }
  }
  for (const p of pairs) {
    if (p.state === 'paused' && !p.handPaused && !p.testingStoppedAt && !(p.testJobId && liveIds.has(p.testJobId))) {
      problems.push(`${p.id} is paused and no job will ever test it`)
    }
  }

  if (problems.length === 0) log(`  CHECK passed: ${requestsBefore.length} requests each match one recorded try, ${finished.length} tries with an outcome each match one request, no delivery is left with nothing to send it, no job is left for a finished delivery`)
  else for (const problem of problems) log(`  CHECK FAILED: ${problem}`)
  return problems.length === 0
}

// Waits until the worker has nothing left to settle, so a snapshot is not taken mid-step.
const quiet = (pairId: string, seconds = 60) =>
  waitFor('the worker to settle', async () => {
    const [inTheAir, jobs, deliveries, pair] = await Promise.all([
      prisma.try.count({ where: { outcome: null } }),
      liveJobs(),
      prisma.delivery.findMany({ where: { pairId, state: 'waiting' } }),
      pairOf(pairId),
    ])
    const held = pair.state === 'paused' || pair.handPaused
    return inTheAir === 0 && jobs.every((j) => j.state === 'created') && deliveries.every((d) => (held ? d.jobId === null : d.jobId !== null))
  }, seconds)

async function pauseWithHeld(pairId: string, sender: string, appId: string, eventIds: string[]) {
  app(appId).mode = 'failing'
  await startWorker()
  await send(sender, eventIds)
  await waitFor('the pair to pause', async () => (await pairOf(pairId)).state === 'paused', 60)
  await quiet(pairId)
}

// ---------- the cases ----------

const ORDERS = 'stripe->orders'
const cases: Record<number, { title: string; run: () => Promise<boolean> }> = {
  1: {
    title: 'Saved together: an event, its deliveries and their jobs are one step',
    run: async () => {
      await reset({ orders: 'working', emails: 'working' }, [['stripe', 'orders'], ['stripe', 'emails']])
      const counts = async () => ({
        events: await prisma.event.count(),
        deliveries: await prisma.delivery.count(),
        jobs: (await liveJobs()).length,
      })
      log('  No worker is running. The save goes through port 6543, as the Vercel function would.')
      try {
        await prisma.$transaction(async (tx) => {
          await saveEvent(tx, boss, { id: 'evt-undone', sender: 'stripe', payload: {} })
          throw new Error('undone on purpose')
        })
      } catch (error) {
        log(`  save of evt-undone was undone after the event, 2 deliveries and 2 jobs were written: ${String(error)}`)
      }
      const afterUndo = await counts()
      log(`  after the undone save: ${JSON.stringify(afterUndo)}`)
      await send('stripe', ['evt-saved'])
      const afterSave = await counts()
      log(`  after a good save of one event for two apps: ${JSON.stringify(afterSave)}`)
      await show('tables')
      const jobIds = new Set((await liveJobs()).map((j) => j.id))
      const linked = (await prisma.delivery.findMany()).every((d) => d.jobId !== null && jobIds.has(d.jobId))
      log(`  each delivery points at its own job: ${linked}`)
      return afterUndo.events === 0 && afterUndo.deliveries === 0 && afterUndo.jobs === 0 && afterSave.events === 1 && afterSave.deliveries === 2 && afterSave.jobs === 2 && linked
    },
  },

  2: {
    title: 'A delivery that works',
    run: async () => {
      await reset({ orders: 'working' }, [['stripe', 'orders']])
      await startWorker()
      await send('stripe', ['evt-1'])
      await waitFor('the delivery', async () => (await deliveriesOf(ORDERS)).every((d) => d.state === 'delivered'), 30)
      await sleep(1500)
      await show('after')
      const [delivery] = await deliveriesOf(ORDERS)
      const only = delivery?.tries[0]
      const pass = received.length === 1 && received[0]?.eventId === 'evt-1' && delivery?.tries.length === 1 && only?.outcome === 'success' && only.statusCode === 200 && (await liveJobs()).length === 0
      return (await check()) && pass
    },
  },

  3: {
    title: 'One event failing alone while others work',
    run: async () => {
      await reset({ orders: 'working' }, [['stripe', 'orders']])
      app('orders').perEvent.set('evt-bad', { delayMs: 0, status: 500 })
      await startWorker()
      await send('stripe', ['good-000'])
      await waitFor('the first good event', async () => (await deliveriesOf(ORDERS)).every((d) => d.state === 'delivered'), 30)
      await send('stripe', ['evt-bad'])
      let goodSent = 0
      let pausedSeen = false
      const bad = () => prisma.delivery.findFirstOrThrow({ where: { eventId: 'evt-bad' }, include: { tries: { orderBy: { startedAt: 'asc' } } } })
      while ((await bad()).state === 'waiting') {
        goodSent += 1
        await send('stripe', [`good-${String(goodSent).padStart(3, '0')}`])
        if ((await pairOf(ORDERS)).state === 'paused') pausedSeen = true
        await sleep(1500)
        if (Date.now() - caseStartedAt > 180_000) throw new Error('evt-bad never got stuck')
      }
      await waitFor('the good events', async () => (await prisma.delivery.count({ where: { state: 'waiting' } })) === 0, 60)
      await sleep(1500)
      const stuck = await bad()
      const starts = stuck.tries.map((t) => t.startedAt.getTime())
      const gaps = starts.slice(1).map((at, i) => ((at - (starts[i] ?? at)) / 1000).toFixed(1))
      log(`  evt-bad: ${stuck.state}, ${stuck.tries.length} tries, all ${stuck.tries.map((t) => t.outcome).join('/')}`)
      log(`  gaps between its tries: ${gaps.join('s, ')}s. Decided ${real.retryGapsSeconds.join('s, ')}s, shortened here to ${used.retryGapsSeconds.join('s, ')}s. The extra is the time one try takes from this machine.`)
      const pair = await pairOf(ORDERS)
      log(`  pair: ${pair.state}, pause number ${pair.pauseNumber} (0 means it was never paused), seen paused while running: ${pausedSeen}`)
      const good = await prisma.delivery.findMany({ where: { eventId: { startsWith: 'good-' } }, include: { tries: true } })
      const goodOnce = good.every((d) => d.state === 'delivered' && d.tries.length === 1 && received.filter((r) => r.eventId === d.eventId).length === 1)
      log(`  ${good.length} other events, each delivered with exactly one request: ${goodOnce}`)
      const badRequests = received.filter((r) => r.eventId === 'evt-bad').length
      log(`  requests the app received for evt-bad: ${badRequests}`)
      await show('after', { brief: true })
      const gapsRight = gaps.every((gap, i) => Number(gap) >= (used.retryGapsSeconds[i] ?? 0))
      return (await check()) && stuck.state === 'stuck' && stuck.tries.length === 5 && badRequests === 5 && pair.pauseNumber === 0 && !pausedSeen && goodOnce && gapsRight
    },
  },

  4: {
    title: 'The pause: held events, one test per interval, a different event each time, then slower, then stopped',
    run: async () => {
      await reset({ orders: 'failing' }, [['stripe', 'orders']])
      await pauseWithHeld(ORDERS, 'stripe', 'orders', ids('evt', 3))
      const pausedAt = (await pairOf(ORDERS)).pausedAt?.getTime() ?? 0
      await show('just after the third failed try in a row')
      const normalBeforePause = received.length

      await send('stripe', ids('late', 2))
      await quiet(ORDERS)
      await show('two more events arrived during the pause')

      log(`  now watching tests until they stop. Decided: every ${real.testEverySeconds}s, after ${real.testLaterAfterSeconds}s every ${real.testEveryLaterSeconds}s, stop after ${real.stopTestingAfterSeconds}s.`)
      log(`  Shortened here: every ${used.testEverySeconds}s, after ${used.testLaterAfterSeconds}s every ${used.testEveryLaterSeconds}s, stop after ${used.stopTestingAfterSeconds}s.`)
      await waitFor('testing to stop', async () => (await pairOf(ORDERS)).testingStoppedAt !== null, used.stopTestingAfterSeconds + 60)
      await sleep(2000)

      const afterPause = received.slice(normalBeforePause)
      const tests = await prisma.try.findMany({ where: { kind: 'test' }, orderBy: { startedAt: 'asc' }, include: { delivery: true } })
      log(`  tests, as "event, seconds since the pause started": ${tests.map((t) => `${t.delivery.eventId} ${((t.startedAt.getTime() - pausedAt) / 1000).toFixed(1)}`).join(' | ')}`)
      const normalAfterPause = await prisma.try.count({ where: { kind: 'normal', startedAt: { gt: new Date(pausedAt) } } })
      log(`  requests the app received after the pause started: ${afterPause.length}, of them tests: ${tests.length}, normal tries started after the pause: ${normalAfterPause}`)
      const neverSameTwice = tests.every((t, i) => i === 0 || t.deliveryId !== tests[i - 1]?.deliveryId)
      const eachHeldTested = new Set(tests.map((t) => t.delivery.eventId)).size === 5
      log(`  no two tests in a row used the same event: ${neverSameTwice}; all 5 held events were used: ${eachHeldTested}`)
      await show('after testing stopped')
      const pair = await pairOf(ORDERS)
      const late = await prisma.delivery.findMany({ where: { eventId: { startsWith: 'late-' } }, include: { tries: { where: { kind: 'normal' } } } })
      const lateHeld = late.every((d) => d.state === 'waiting' && d.jobId === null && d.tries.length === 0)
      return (await check()) && normalAfterPause === 0 && afterPause.length === tests.length && neverSameTwice && eachHeldTested && lateHeld && pair.state === 'paused' && pair.testJobId === null
    },
  },

  5: {
    title: 'Coming back: a test is accepted, the pair resumes, held events go out',
    run: async () => {
      await reset({ orders: 'failing' }, [['stripe', 'orders']])
      await pauseWithHeld(ORDERS, 'stripe', 'orders', ids('evt', 8))
      await show('paused with 8 events held')
      const before = received.length
      app('orders').mode = 'working'
      log(`  the app is switched to working at ${since(Date.now())}`)
      await waitFor('everything to be delivered', async () => (await prisma.delivery.count({ where: { state: { not: 'delivered' } } })) === 0, 90)
      await sleep(1500)
      await show('after')
      const order = received.slice(before).map((r) => r.eventId)
      // Two go out at a time, so neighbours may swap at the app. Anything further out of place is not oldest first.
      const afterTest = order.slice(1)
      const sorted = [...afterTest].sort()
      const oldestFirst = afterTest.every((id, i) => Math.abs(sorted.indexOf(id) - i) < PER_APP_LIMIT)
      log(`  order the events went out in after the switch: ${order.join(', ')}`)
      log(`  oldest first after the test, which is the first one: ${oldestFirst} (${PER_APP_LIMIT} go out at a time, so neighbours may swap)`)
      const pair = await pairOf(ORDERS)
      return (await check()) && pair.state === 'sending' && pair.failuresInARow === 0 && (await liveJobs()).length === 0 && order.length === 8 && oldestFirst
    },
  },

  6: {
    title: 'Failing again during catch-up',
    run: async () => {
      await reset({ orders: 'failing' }, [['stripe', 'orders']])
      await pauseWithHeld(ORDERS, 'stripe', 'orders', ids('evt', 10))
      app('orders').acceptOnly = 4
      log(`  at ${since(Date.now())} the app starts accepting, but only 4 requests (the test and 3 more), then fails again`)
      await waitFor('the second pause', async () => (await pairOf(ORDERS)).pauseNumber === 2, 90)
      await quiet(ORDERS)
      await show('paused again')
      const pair = await pairOf(ORDERS)
      const deliveries = await deliveriesOf(ORDERS)
      const delivered = deliveries.filter((d) => d.state === 'delivered').length
      const held = deliveries.filter((d) => d.state === 'waiting' && d.jobId === null).length
      log(`  delivered ${delivered}, held again ${held}`)
      await waitFor('a test of the second pause', async () => (await prisma.try.count({ where: { kind: 'test', pauseNumber: 2 } })) > 0, 30)
      log(`  a test of the second pause went out at ${since((await prisma.try.findFirstOrThrow({ where: { kind: 'test', pauseNumber: 2 } })).startedAt)}`)
      const checked = await check()
      app('orders').acceptOnly = null
      app('orders').mode = 'working'
      await waitFor('everything to be delivered', async () => (await prisma.delivery.count({ where: { state: { not: 'delivered' } } })) === 0, 90)
      await sleep(1500)
      await show('after the app is fixed for good', { brief: true })
      return checked && (await check()) && pair.state === 'paused' && delivered === 4 && held === 6
    },
  },

  7: {
    title: 'A late reply does not change the count or the pause',
    run: async () => {
      await reset({ orders: 'working' }, [['stripe', 'orders']])
      const orders = app('orders')
      orders.perEvent.set('slow-ok', { delayMs: 14_000, status: 200 })
      orders.perEvent.set('slow-fail', { delayMs: 14_000, status: 500 })
      for (const id of ids('fail', 3)) orders.perEvent.set(id, { delayMs: 0, status: 500 })
      log('  for this case only: the worker waits up to 30s for a reply and runs 4 at once per app, so two slow requests can be in the air while three fast ones fail')
      await startWorker({ TIMEOUT_MS: '30000', PER_APP_LIMIT: '4' })
      await send('stripe', ['slow-ok', 'slow-fail'])
      await waitFor('both slow requests to reach the app', () => received.length === 2, 30)
      await Promise.all(ids('fail', 3).map((id) => send('stripe', [id])))
      await waitFor('the pair to pause', async () => (await pairOf(ORDERS)).state === 'paused', 30)
      const atPause = await pairOf(ORDERS)
      await show('paused, with two requests still in the air')
      await waitFor('the two late replies', async () => (await prisma.try.count({ where: { outcome: null, kind: 'normal' } })) === 0, 40)
      await sleep(1500)
      const afterReplies = await pairOf(ORDERS)
      await show('after both late replies were recorded')
      const slowOk = await prisma.delivery.findFirstOrThrow({ where: { eventId: 'slow-ok' }, include: { tries: { where: { kind: 'normal' } } } })
      const slowFail = await prisma.delivery.findFirstOrThrow({ where: { eventId: 'slow-fail' }, include: { tries: { where: { kind: 'normal' } } } })
      const unchanged = atPause.state === afterReplies.state && atPause.failuresInARow === afterReplies.failuresInARow && atPause.pauseNumber === afterReplies.pauseNumber && atPause.pausedAt?.getTime() === afterReplies.pausedAt?.getTime()
      log(`  pair before the late replies: ${atPause.state}, count ${atPause.failuresInARow}, pause number ${atPause.pauseNumber}, paused at ${since(atPause.pausedAt ?? 0)}`)
      log(`  pair after the late replies:  ${afterReplies.state}, count ${afterReplies.failuresInARow}, pause number ${afterReplies.pauseNumber}, paused at ${since(afterReplies.pausedAt ?? 0)}  -> unchanged: ${unchanged}`)
      log(`  slow-ok: ${slowOk.state}, its try: ${slowOk.tries[0]?.outcome}, recorded at ${since(slowOk.tries[0]?.finishedAt ?? 0)}`)
      log(`  slow-fail: ${slowFail.state}, job ${slowFail.jobId ? 'yes' : 'no'} (held), its try: ${slowFail.tries[0]?.outcome}`)
      return (await check()) && unchanged && afterReplies.state === 'paused' && slowOk.state === 'delivered' && slowOk.tries[0]?.outcome === 'success' && slowFail.state === 'waiting' && slowFail.jobId === null && slowFail.tries[0]?.outcome === 'failure'
    },
  },

  8: {
    title: 'The worker is killed mid-delivery, and mid-test',
    run: async () => {
      await reset({ orders: 'working' }, [['stripe', 'orders']])
      app('orders').perEvent.set('evt-kill', { delayMs: 2_500, status: 200 })
      await startWorker()
      await send('stripe', ['evt-kill'])
      await waitFor('the request to reach the app', () => received.length === 1, 30)
      killWorker()
      const killedAt = Date.now()
      log(`  the app received evt-kill at ${since(received[0]?.at ?? 0)} and the worker was killed at ${since(killedAt)}, before the reply`)
      await show('right after the kill')
      app('orders').perEvent.clear()
      await startWorker()
      const restartedAt = Date.now()
      log(`  a new worker was ready at ${since(restartedAt)}`)
      await waitFor('the event to be sent again', () => received.length === 2, 90)
      const sentAgainAt = received[1]?.at ?? 0
      await waitFor('the delivery', async () => (await deliveriesOf(ORDERS)).every((d) => d.state === 'delivered'), 30)
      await sleep(1500)
      await show('after')
      log(`  sent again ${((sentAgainAt - killedAt) / 1000).toFixed(1)}s after the kill, ${((sentAgainAt - restartedAt) / 1000).toFixed(1)}s after the new worker was ready`)
      log(`  not shortened: pg-boss gives up on a running job after ${JOB_EXPIRES_AFTER_SECONDS}s and looks for such jobs every ${CHECK_FOR_EXPIRED_EVERY_SECONDS}s`)
      const [delivery] = await deliveriesOf(ORDERS)
      const pair = await pairOf(ORDERS)
      const sameId = received.every((r) => r.eventId === 'evt-kill')
      log(`  both requests carried the same event ID: ${sameId}; note on the first try: "${delivery?.tries[0]?.note}"`)
      const deliveryPass = (await check()) && sameId && delivery?.tries.length === 2 && delivery.tries[0]?.outcome === 'no_reply_recorded' && delivery.tries[1]?.outcome === 'success' && delivery.state === 'delivered' && delivery.triesLeft === 3 && pair.failuresInARow === 0 && pair.state === 'sending'

      log('  -- second half: killed in the middle of a test')
      await reset({ orders: 'failing' }, [['stripe', 'orders']])
      await pauseWithHeld(ORDERS, 'stripe', 'orders', ids('evt', 3))
      app('orders').mode = 'too slow'
      await waitFor('a test to reach the app', async () => (await prisma.try.count({ where: { kind: 'test', outcome: null } })) === 1, 60)
      killWorker()
      const testKilledAt = Date.now()
      log(`  the worker was killed at ${since(testKilledAt)} with a test in the air`)
      app('orders').mode = 'working'
      await startWorker()
      await waitFor('everything to be delivered', async () => (await prisma.delivery.count({ where: { state: { not: 'delivered' } } })) === 0, 120)
      await sleep(1500)
      await show('after')
      const lostTest = await prisma.try.findFirst({ where: { kind: 'test', outcome: 'no_reply_recorded' } })
      const nextTest = await prisma.try.findFirst({ where: { kind: 'test', outcome: 'success' } })
      log(`  the test that was in the air is recorded as: ${lostTest?.outcome}; the next test went out ${(((nextTest?.startedAt.getTime() ?? 0) - testKilledAt) / 1000).toFixed(1)}s after the kill and was accepted`)
      return deliveryPass && (await check()) && lostTest !== null && nextTest !== null
    },
  },

  9: {
    title: 'A slow app beside a healthy one, 100 events each',
    run: async () => {
      await reset({ healthy: 'working', slow: 'slow', tooslow: 'too slow' }, [['stripe', 'healthy'], ['shopify', 'slow'], ['github', 'tooslow']])
      log(`  "slow" answers OK after ${SLOW_MS / 1000}s (real 5s), "too slow" after ${TOO_SLOW_MS / 1000}s (real 15s), and the worker waits ${used.timeoutMs / 1000}s (real 10s)`)
      const slowIds = ids('slow', 100)
      const tooSlowIds = ids('tooslow', 100)
      for (let i = 0; i < 100; i += 4) {
        await Promise.all([...slowIds.slice(i, i + 4).map((id) => send('shopify', [id])), ...tooSlowIds.slice(i, i + 4).map((id) => send('github', [id]))])
      }
      log(`  all 200 events for the two slow apps were saved by ${since(Date.now())}, before the worker starts, so both have a full backlog`)
      await startWorker()
      let healthySent = 0
      while ((await prisma.delivery.count({ where: { pairId: 'shopify->slow', state: { not: 'delivered' } } })) > 0) {
        healthySent += 1
        await send('stripe', [`healthy-${String(healthySent).padStart(3, '0')}`])
        await sleep(1000)
        if (Date.now() - caseStartedAt > 900_000) throw new Error('the slow app never finished')
      }
      await waitFor('the healthy events', async () => (await prisma.delivery.count({ where: { pairId: 'stripe->healthy', state: { not: 'delivered' } } })) === 0, 60)
      await quiet('github->tooslow')
      await show('after', { brief: true })

      const waitsOf = (appId: string) =>
        received
          .filter((r) => r.appId === appId)
          .map((r) => (r.at - (savedAt.get(r.eventId) ?? r.at)) / 1000)
          .sort((a, b) => a - b)
      const waits = waitsOf('healthy')
      const at = (share: number) => (waits[Math.min(waits.length - 1, Math.floor(waits.length * share))] ?? 0).toFixed(1)
      log(`  healthy app: ${waits.length} events, seconds from saved to received: fastest ${at(0)}, middle ${at(0.5)}, 95 in 100 within ${at(0.95)}, slowest ${at(1)}`)
      log(`  most requests the worker had open at once, measured at the apps: healthy ${app('healthy').mostRunning}, slow ${app('slow').mostRunning}, too slow ${app('tooslow').mostRunning}, all together ${totals.mostRunning}`)
      log(`  limits: ${PER_APP_LIMIT} per app, ${TOTAL_LIMIT} in total. Three apps at ${PER_APP_LIMIT} each is ${PER_APP_LIMIT * 3}, so the total limit was not what held them here.`)
      const slowOnce = slowIds.every((id) => received.filter((r) => r.eventId === id).length === 1)
      const tooSlow = await pairOf('github->tooslow')
      log(`  slow app: each of its 100 events received exactly once: ${slowOnce}`)
      log(`  too slow app: its pair is ${tooSlow.state} after ${tooSlow.failuresInARow} tries in a row got no reply in time`)
      const perAppHeld = [app('healthy'), app('slow'), app('tooslow')].every((a) => a.mostRunning <= PER_APP_LIMIT)
      const firstHalf = (await check()) && perAppHeld && totals.mostRunning <= TOTAL_LIMIT && slowOnce && tooSlow.state === 'paused' && Number(at(0.95)) < 8

      log('  -- second half: what happens when the total limit is reached')
      await reset({ healthy: 'working', slow: 'slow' }, [['stripe', 'healthy'], ['shopify', 'slow']])
      log('  for this half only the total limit is 2, the same as the limit per app, so one slow app can fill it')
      await send('shopify', ids('slow', 20))
      await startWorker({ TOTAL_LIMIT: '2' })
      await waitFor('the slow app to have 2 requests open', () => app('slow').running === 2, 60)
      await send('stripe', ids('healthy', 5))
      await waitFor('everything to be delivered', async () => (await prisma.delivery.count({ where: { state: { not: 'delivered' } } })) === 0, 300)
      await sleep(1500)
      const healthyWaits = waitsOf('healthy')
      const slowDone = Math.max(...received.filter((r) => r.appId === 'slow').map((r) => r.at))
      log(`  the 5 healthy events waited ${healthyWaits.map((w) => w.toFixed(1)).join('s, ')}s. The slow app got its last event at ${since(slowDone)}, the healthy app its first at ${since(Math.min(...received.filter((r) => r.appId === 'healthy').map((r) => r.at)))}.`)
      log(`  most open at once: slow ${app('slow').mostRunning}, all together ${totals.mostRunning}`)
      return firstHalf && (await check()) && totals.mostRunning <= 2
    },
  },

  10: {
    title: "Riya's controls: re-send one, re-send 300, re-send into a pause, pause by hand, try now",
    run: async () => {
      await reset({ orders: 'working' }, [['stripe', 'orders']])
      await startWorker()
      await send('stripe', ['evt-1'])
      await waitFor('the delivery', async () => (await deliveriesOf(ORDERS)).every((d) => d.state === 'delivered'), 30)
      const [first] = await deliveriesOf(ORDERS)
      if (!first) throw new Error('no delivery')
      await resend(prisma, boss, [first.id])
      await waitFor('the re-send', async () => received.length === 2 && (await deliveriesOf(ORDERS)).every((d) => d.state === 'delivered'), 30)
      await sleep(1500)
      await show('a) one delivered event re-sent')
      const [again] = await deliveriesOf(ORDERS)
      const resendOne = received.length === 2 && received.every((r) => r.eventId === 'evt-1') && again?.resends === 1 && again.tries.length === 2 && again.tries[1]?.afterResend === 1
      log(`  a) same event ID both times: ${received.every((r) => r.eventId === 'evt-1')}; history has a second line marked as after re-send 1: ${again?.tries[1]?.afterResend === 1}`)
      const checkA = await check()

      log('  -- c) re-send into a paused pair, d) pause by hand, e) try now')
      app('orders').mode = 'failing'
      await send('stripe', ids('evt-p', 3))
      await waitFor('the pair to pause', async () => (await pairOf(ORDERS)).state === 'paused', 60)
      await quiet(ORDERS)
      await resend(prisma, boss, [first.id])
      await sleep(3000)
      const heldAgain = await prisma.delivery.findUniqueOrThrow({ where: { id: first.id } })
      const normalTriesSince = await prisma.try.count({ where: { deliveryId: first.id, kind: 'normal', afterResend: 2 } })
      const resendIntoPause = heldAgain.state === 'waiting' && heldAgain.jobId === null && heldAgain.resends === 2 && normalTriesSince === 0
      await show('c) evt-1 re-sent while its pair is paused')
      log(`  c) evt-1 is ${heldAgain.state} with no job and ${normalTriesSince} normal tries since, so it waits with the held events: ${resendIntoPause}`)

      await handPause(prisma, boss, 'orders')
      await quiet(ORDERS)
      const atHandPause = received.length
      await send('stripe', ['evt-during-hand-pause'])
      log(`  d) paused by hand at ${since(Date.now())}. Watching for ${used.testEverySeconds * 3}s, which is 3 test intervals.`)
      await sleep(used.testEverySeconds * 3 * 1000)
      const quietDuringHandPause = received.length === atHandPause
      await show('d) during the hand pause')
      log(`  d) requests the app received during the hand pause, tests included: ${received.length - atHandPause}`)
      const checkD = await check()

      await handResume(prisma, boss, 'orders')
      log(`  d) resumed by hand at ${since(Date.now())}, while the app is still failing`)
      await waitFor('the pair to pause again by itself', async () => { const p = await pairOf(ORDERS); return p.state === 'paused' && !p.handPaused }, 60)
      await quiet(ORDERS)
      const pausedAt = (await pairOf(ORDERS)).pausedAt?.getTime() ?? 0
      log(`  e) waiting until the pause is ${used.testLaterAfterSeconds}s old, when tests are ${used.testEveryLaterSeconds}s apart, so "try now" is easy to tell from the next planned test`)
      await waitFor('a failed test in the slower phase', async () => (await prisma.try.count({ where: { kind: 'test', outcome: 'failure', startedAt: { gt: new Date(pausedAt + used.testLaterAfterSeconds * 1000) } } })) > 0, 90)
      await quiet(ORDERS)
      app('orders').mode = 'working'
      const before = received.length
      const pressedAt = Date.now()
      await tryNow(prisma, boss, ORDERS)
      await waitFor('the test', () => received.length > before, 30)
      const testArrived = ((received[before]?.at ?? 0) - pressedAt) / 1000
      log(`  e) "try now" was pressed right after a failed test, with the next planned one ${used.testEveryLaterSeconds}s away. A test reached the app ${testArrived.toFixed(1)}s after the press.`)
      await waitFor('everything to be delivered', async () => (await prisma.delivery.count({ where: { state: { not: 'delivered' } } })) === 0, 90)
      await sleep(1500)
      await show('e) after try now, the pair resumed and caught up', { brief: true })
      const checkE = await check()

      log('  -- b) re-send 300 at once')
      await reset({ a: 'working', b: 'working', c: 'working', d: 'working', e: 'working' }, [['stripe', 'a'], ['stripe', 'b'], ['stripe', 'c'], ['stripe', 'd'], ['stripe', 'e']])
      const eventIds = ids('old', 60)
      await prisma.event.createMany({ data: eventIds.map((id) => ({ id, sender: 'stripe', payload: {} })) })
      await prisma.delivery.createMany({ data: eventIds.flatMap((eventId) => ['a', 'b', 'c', 'd', 'e'].map((appId) => ({ eventId, pairId: `stripe->${appId}`, state: 'delivered' as const, triesLeft: 4 }))) })
      const all = await prisma.delivery.findMany({ select: { id: true } })
      log(`  ${all.length} deliveries were written straight into the tables as already delivered (60 events, 5 apps), to have something to re-send`)
      const resendStarted = Date.now()
      await resend(prisma, boss, all.map((d) => d.id))
      log(`  re-send of ${all.length} in one step took ${((Date.now() - resendStarted) / 1000).toFixed(1)}s`)
      const queued = await prisma.delivery.count({ where: { state: 'waiting', jobId: { not: null }, resends: 1, triesLeft: 5 } })
      log(`  right after: ${queued} deliveries waiting with a job and a fresh 5 tries, ${(await liveJobs()).length} jobs`)
      await startWorker()
      await waitFor('all 300 to be delivered', async () => (await prisma.delivery.count({ where: { state: { not: 'delivered' } } })) === 0, 600)
      await sleep(1500)
      await show('b) after', { brief: true })
      const eachOnce = ['a', 'b', 'c', 'd', 'e'].every((appId) => eventIds.every((id) => received.filter((r) => r.appId === appId && r.eventId === id).length === 1))
      log(`  each of the 5 apps received each of the 60 events exactly once: ${eachOnce}; most open at once: per app ${Math.max(...['a', 'b', 'c', 'd', 'e'].map((id) => app(id).mostRunning))}, all together ${totals.mostRunning} (limits ${PER_APP_LIMIT} and ${TOTAL_LIMIT})`)
      const checkB = await check()
      return resendOne && checkA && resendIntoPause && quietDuringHandPause && checkD && checkE && testArrived < used.testEverySeconds && queued === 300 && eachOnce && checkB && totals.mostRunning <= TOTAL_LIMIT
    },
  },
}

// ---------- run ----------

const wanted = process.argv.slice(2).map(Number)
const toRun = wanted.length > 0 ? wanted : Object.keys(cases).map(Number)

await new Promise<void>((resolve) => server.listen(APPS_PORT, '127.0.0.1', resolve))

// pg-boss installs its own tables on the first start, which needs a session connection (port 5432).
const installer = new PgBoss({ connectionString: requireEnv('DIRECT_URL'), schema: BOSS_SCHEMA, max: 2, supervise: false, schedule: false })
installer.on('error', (error) => console.error('pg-boss error (install):', error))
await installer.start()
if (!(await installer.getQueue(DELIVERIES))) {
  await installer.createQueue(DELIVERIES, { expireInSeconds: JOB_EXPIRES_AFTER_SECONDS, retryLimit: 10, retryDelay: 0 })
}
await installer.stop()

await boss.start()

const results: string[] = []
for (const number of toRun) {
  const found = cases[number]
  if (!found) throw new Error(`no case ${number}`)
  logFile = `results/case-${String(number).padStart(2, '0')}.txt`
  writeFileSync(logFile, '')
  log(`CASE ${number}: ${found.title}`)
  log(`  times: reply limit ${used.timeoutMs / 1000}s (decided ${real.timeoutMs / 1000}s), retry gaps ${used.retryGapsSeconds.join('/')}s (decided ${real.retryGapsSeconds.join('/')}s), test every ${used.testEverySeconds}s (decided ${real.testEverySeconds}s)`)
  log(`  limits: ${PER_APP_LIMIT} at once per app, ${TOTAL_LIMIT} in total; worker pools: Prisma ${WORKER_PRISMA_POOL}, pg-boss ${WORKER_BOSS_POOL}`)
  let passed = false
  try {
    passed = await found.run()
  } catch (error) {
    log(`  ERROR: ${error instanceof Error ? error.stack : String(error)}`)
    if (worker) await show('state when it went wrong', { brief: true }).catch(() => undefined)
  }
  await stopWorker()
  const verdict = `CASE ${number} ${passed ? 'PASSED' : 'FAILED'}: ${found.title}`
  log(verdict)
  log()
  results.push(verdict)
}

logFile = 'results/summary.txt'
log(results.join('\n'))
log(`Most database connections the worker held in these cases: Prisma ${mostConnections.prisma}, pg-boss ${mostConnections.boss}, together ${mostConnections.prisma + mostConnections.boss} (Supabase allows 15 in session mode)`)

await boss.stop()
await prisma.$disconnect()
await pool.end()
server.close()
server.closeAllConnections()
