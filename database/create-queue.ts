import { PgBoss } from 'pg-boss'
import { DELIVERY_QUEUE } from './queue.ts'

const connectionString = process.env.DIRECT_URL
if (!connectionString) throw new Error('DIRECT_URL is not set')

const boss = new PgBoss({ connectionString, supervise: false, schedule: false, registerInstance: false })
boss.on('error', (error) => {
  throw error
})
await boss.start()
await boss.createQueue(DELIVERY_QUEUE)
await boss.stop()
