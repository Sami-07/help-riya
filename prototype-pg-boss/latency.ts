import pg from 'pg'

for (const [name, url] of [['6543 transaction mode', process.env.DATABASE_URL], ['5432 session mode', process.env.DIRECT_URL]] as const) {
  const client = new pg.Client({ connectionString: url, application_name: 'proto-latency' })
  const t0 = Date.now()
  await client.connect()
  const connectMs = Date.now() - t0
  const times: number[] = []
  for (let i = 0; i < 10; i++) {
    const t = Date.now()
    await client.query('select 1')
    times.push(Date.now() - t)
  }
  const who = await client.query("select current_user, application_name, count(*)::int as n from pg_stat_activity where usename = current_user group by 1, 2")
  console.log(name, { connectMs, selectMs: times, sessions: who.rows.map((r) => `${r.application_name}:${r.n}`) })
  await client.end()
}
