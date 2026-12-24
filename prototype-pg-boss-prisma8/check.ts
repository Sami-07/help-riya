// THROWAWAY PROTOTYPE for ticket 25. Never merged.
// Question: can a pg-boss job and a Prisma 8.0.1 write be saved in one transaction?

import postgres from '@prisma/orm-postgres/runtime'
import { contractFromJson } from '@prisma/orm-postgres/static'
import pg from 'pg'
import { fromPrisma, PgBoss } from 'pg-boss'
import type { Contract } from './src/prisma/contract.d.ts'
import contractJson from './src/prisma/contract.json' with { type: 'json' }

const url = process.env.DATABASE_URL
if (!url) throw new Error('DATABASE_URL is not set')
const QUEUE = 'p8_check'
const quietLog = { info() {}, warn() {}, error: console.error }

const contract = contractFromJson<Contract>(contractJson)
const admin = new pg.Client({ connectionString: url })
await admin.connect()
await admin.query('create table if not exists prototype_wipe_me.p8_note (id text primary key)')
await admin.query('truncate prototype_wipe_me.p8_note')

const boss = new PgBoss({ connectionString: url, schema: 'prototype_wipe_me_pgboss', max: 2, supervise: false, schedule: false, migrate: false })
boss.on('error', console.error)
await boss.start()
await boss.createQueue(QUEUE)
await boss.deleteAllJobs(QUEUE)

const counts = async () => ({
  notes: (await admin.query('select count(*)::int as n from prototype_wipe_me.p8_note')).rows[0].n,
  jobs: (await admin.query(`select count(*)::int as n from prototype_wipe_me_pgboss.job where name = '${QUEUE}'`)).rows[0].n,
})

console.log('1. pg-boss\'s own Prisma adapter, fromPrisma(tx), inside a Prisma 8 transaction')
const db = postgres({ contract, url, poolOptions: { max: 2 }, log: quietLog })
try {
  await db.transaction(async (tx) => {
    await tx.orm.prototype_wipe_me.Note.create({ id: 'adapter' })
    // @ts-expect-error a Prisma 8 transaction has no $queryRawUnsafe, which is all fromPrisma calls
    await boss.send(QUEUE, { note: 'adapter' }, { db: fromPrisma(tx) })
  })
  console.log('   worked')
} catch (error) {
  console.log(`   failed: ${error instanceof Error ? error.message : String(error)}`)
}
console.log(`   after: ${JSON.stringify(await counts())}`)
await db.close()

console.log('2. Prisma 8 and pg-boss given the same pg connection, with begin and commit sent by us')
for (const ending of ['rollback', 'commit'] as const) {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  const onClient = postgres({ contract, pg: client, log: quietLog })
  await client.query('begin')
  await onClient.orm.prototype_wipe_me.Note.create({ id: `shared-${ending}` })
  await boss.send(QUEUE, { note: ending }, { db: { executeSql: (text, values) => client.query(text, values) } })
  await client.query(ending)
  console.log(`   after ${ending}: ${JSON.stringify(await counts())}`)
  await client.end()
}

await boss.deleteAllJobs(QUEUE)
await boss.deleteQueue(QUEUE)
await boss.stop()
await admin.query('drop table prototype_wipe_me.p8_note')
await admin.end()
