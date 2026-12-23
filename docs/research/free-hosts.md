# Free hosts for the receiver, the worker and Postgres

Research for issue #6. Every page below was read on 2026-12-23. Free tiers change often, so re-check a number before relying on it.

## Short answer

No single free host runs all three parts without a catch, but several pairings work.

- **Receiver:** Vercel's free plan (called Hobby) is the only free option found that does not sleep, needs no payment card and scales by itself for a burst of requests. Every free container host (Render, Koyeb, Railway) puts the service to sleep when idle, and the wake-up time ranges from about 1 second to about 1 minute.
- **Worker:** A free, always-running worker process is rare. Render and Koyeb do not allow free workers at all. Vercel, Fly.io, Railway and Northflank each offer one with a quota, a card requirement or a beta label. The other route is a short function that something else calls on a timer. The free timers found are: Vercel Schedules (every 15 minutes at best on Hobby), Supabase Cron inside the database (down to every second), Cloudflare Cron Triggers (every minute), cron-job.org (every minute) and GitHub Actions (every 5 minutes, often late).
- **Postgres:** Supabase's free database stays on and is paused only after a week without activity. Neon's free database suspends after 5 idle minutes and wakes in a few hundred milliseconds, but it has a monthly compute allowance that an always-polling worker uses up in about 16.7 days. Render's free database is deleted on a timer that starts at 30 days. Koyeb's free database only runs 5 hours a month.

Two terms used below. A **cold start** is the delay when a sleeping service or database has to start before it can answer. **Connection pooling** means a small program sits in front of Postgres and shares a few real database connections among many clients, so a burst of requests does not run into the database's connection limit.

## Summary table

| Host | Could run | Sleeps when idle, and wake time | Background and schedule limits | Card needed | Anything that expires or runs out |
| --- | --- | --- | --- | --- | --- |
| Vercel (Hobby) | Receiver, dashboard, worker as a timed function; an always-on worker through Daemons (beta) | No idle sleep is described; no wake figure is published | One function run lasts at most 300 s. Schedules: at most every 15 minutes, start time spread over a 15-minute window, 5,000 runs per billing period. Old Cron Jobs: once a day. Daemons: 420 GB-hours of memory a month | Not asked for on the plan page | Monthly allowances (1,000,000 function calls, 4 CPU-hours). Going over usually blocks the feature for 30 days |
| Render (free) | Receiver with the worker inside the same process; Postgres | Web service sleeps after 15 minutes with no inbound traffic; waking takes about 1 minute | No free background workers, no free cron jobs | Not stated as required | Free Postgres stops working 30 days after creation and is deleted 14 days later. 750 instance hours a month |
| Railway (Free plan) | Receiver, worker and Postgres (3 services, 1 project) | A service sleeps after 5 to 10 minutes without outbound traffic; first request may get a 502 error | No cron jobs on Free. A worker that keeps polling the database never sleeps | No | $5 of usage a month; services stop when it is used up. A new account first gets a 30-day trial with a one-time $5 |
| Fly.io (Free plan) | Receiver, worker, Postgres | Not checked | Without a card, every machine is stopped after 5 minutes of running | Yes, for anything lasting | Without a card: $1 credit for 7 days. With a card: $5 a month, and going over bills the whole month |
| Koyeb (free instance) | Receiver with the worker inside the same process | Sleeps after 1 hour with no traffic; waking takes 1 to 5 seconds | Free instance cannot be a worker service. One free instance per organisation | Yes ($29 hold, later released) | Free Postgres: 5 hours of compute a month |
| Cloudflare Workers (Free) | Receiver, timed worker, or only the timer | Does not sleep | 10 ms of CPU per request and per cron run, 50 outgoing requests per run, cron every minute at best, 5 cron triggers, 100,000 requests a day | Not checked | Daily limits reset at 00:00 UTC |
| Neon (Free) | Postgres | Suspends after 5 idle minutes, cannot be turned off; wakes in a few hundred milliseconds | pg_cron only runs while the database is awake | No | 100 compute-unit hours per project a month; database stops when used up. 1 GB storage |
| Supabase (Free) | Postgres, and the timer through Supabase Cron | No short idle sleep. Project paused after 1 week of inactivity | Cron jobs down to every second; can call an HTTP address | Not stated | 500 MB database size quota, 2 free projects |
| Northflank (Sandbox) | Receiver, worker, Postgres | Page says always on | 2 services, 2 jobs, 1 database | Yes | Not stated |
| GitHub Actions | Only the timer | Not applicable | At most every 5 minutes; runs can be late or dropped under load | Not stated | Private repositories have a monthly allowance; each job is rounded up to a whole minute |
| cron-job.org | Only the timer | Not applicable | At most every minute; 30 s timeout per call; job disabled after more than 25 failures in a row | No | Nothing found |

## Reply deadlines of the senders

These are the numbers a sleeping host has to beat.

- Shopify gives the whole request 5 seconds and the connection 1 second, then retries 8 times over 4 hours. Source: [Shopify HTTPS webhooks](https://shopify.dev/docs/apps/build/webhooks/subscribe/https).
- GitHub expects a success reply within 10 seconds. The page read does not promise automatic retries. Source: [GitHub webhook best practices](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks).
- Stripe gives no number. It says to return a success code quickly, lists "timed out" as a failure, and retries for up to three days in live mode and three times over a few hours in a sandbox. Source: [Stripe webhooks](https://docs.stripe.com/webhooks).

## Vercel (Hobby plan)

Vercel runs each route of a Next.js app as a function that starts when a request arrives. There is no always-on server in the usual sense.

- **What is free.** The Hobby plan includes, per month, 1,000,000 function calls, 4 hours of active CPU, 360 GB-hours of memory, 100 GB of data transfer, and 50,000 workflow events. The plan page mentions a card only in the steps for upgrading to Pro. Source: [Hobby plan](https://vercel.com/docs/plans/hobby) (page dated 2026-11-12).
- **What happens over the limit.** In most cases the feature is unavailable until 30 days have passed. Source: [Hobby plan](https://vercel.com/docs/plans/hobby).
- **How long one function may run.** 300 seconds on Hobby, both the default and the maximum. This confirms the earlier lead. Source: [Functions limits](https://vercel.com/docs/functions/limitations) (page dated 2026-12-11).
- **Work after the reply.** Next.js `after()` (or `waitUntil()`) lets a function keep working after it has replied, inside the same 300-second limit. Next.js does not retry that work if it fails. Source: [@vercel/functions reference](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package).
- **Bursts.** Concurrency scales automatically, and one function instance can serve several requests at once. Each new instance opens its own database connection pool, so the total across instances has to stay under the database's limit. Sources: [Functions limits](https://vercel.com/docs/functions/limitations), [@vercel/functions reference](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package).
- **Request size.** A request body may be up to 4.5 MB. Source: [Functions limits](https://vercel.com/docs/functions/limitations).
- **Cron Jobs (the older feature).** On Hobby a cron job may run once per day, and it fires at some point within the chosen hour. A more frequent schedule fails at deploy time. Vercel now labels Cron Jobs as legacy. Source: [Cron Jobs usage and pricing](https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing) (page dated 2026-11-05).
- **Schedules (the newer feature, in beta).** On Hobby a schedule may run at most every 15 minutes. Vercel picks the start time inside a 15-minute window that cannot be shortened on Hobby, so two runs can be anywhere from almost 0 to almost 30 minutes apart (this follows from the rule; the page does not spell it out). A Hobby team may run schedules 5,000 times per billing period; after that, scheduled runs are skipped until the next period. Running every 15 minutes for 30 days is 2,880 runs. The page says limits may change during the beta. Sources: [Schedules limits](https://vercel.com/docs/schedules/limits) (page dated 2026-12-16), [Schedules overview](https://vercel.com/docs/schedules).
- **Queues (beta).** Vercel has its own message queue, available on all plans. Hobby includes 1,000,000 queue operations. A message can be delayed up to 7 days and is retried when the consuming function fails. Sources: [Queues](https://vercel.com/docs/queues), [Queues pricing and limits](https://vercel.com/docs/queues/pricing).
- **Daemons (beta).** A daemon is an always-running container that Vercel restarts if it crashes. It cannot receive inbound traffic, it needs a Dockerfile, and it does not run in preview deployments. On Hobby the quota is 5 active CPU-hours and 420 GB-hours of memory a month. Memory is counted for every hour the instance runs, even when waiting. The smallest size is 1 GiB, so one instance uses the quota in 420 hours, which is 17.5 days. When the quota is reached, Vercel stops the daemons until the first day of the next month (UTC). Sources: [Daemons limits](https://vercel.com/docs/daemons/limits) (page dated 2026-11-08), [Background workers](https://vercel.com/docs/background-workers).
- **Sleep.** Vercel's pages do not describe an idle sleep for functions, and they publish no cold start time. This is unverified in both directions.

## Render (free instances)

- **What is free.** Web services, static sites, one Postgres database and one in-memory key-value store. Background workers and cron jobs have no free option. The cheapest paid worker is $7 a month. Sources: [Render free docs](https://render.com/docs/free), [Render pricing](https://render.com/pricing).
- **Sleep.** A free web service is stopped after 15 minutes without inbound traffic and takes about one minute to start again on the next request. Only HTTP requests and new WebSocket connections wake it. Render may also restart a free web service at any time. Source: [Render free docs](https://render.com/docs/free).
- **Hours.** 750 instance hours per workspace per month, which covers one service running all month (a 31-day month has 744 hours). Time spent asleep does not count. When the hours are used up, all free web services are suspended until the next month. Source: [Render free docs](https://render.com/docs/free).
- **Postgres.** 1 GB of storage, 256 MB of memory, 100 connections, no backups and no connection pooling. The database stops being reachable 30 days after it is created, and is deleted 14 days after that unless upgraded. Sources: [Render free docs](https://render.com/docs/free), [Render pricing](https://render.com/pricing), [Render connection pooling](https://render.com/docs/postgresql-connection-pooling).
- **Card.** The pages do not say a card is required. Without one, running out of the 5 GB monthly bandwidth suspends all free services for the rest of the month.

## Railway (Free plan and trial)

- **Free plan.** $0 a month with $5 of usage included each month, no card. One project with up to 3 services, each up to 1 vCPU and 0.5 GB of memory, one 0.5 GB storage volume. Postgres is allowed as one of the services. Cron jobs and choosing a region are not available. Source: [Railway Free plan](https://docs.railway.com/pricing/free-plan).
- **Sleep.** On the Free plan a service sleeps after 5 to 10 minutes without *outbound* traffic and wakes on the next request. Database connections count as outbound traffic, so a worker that polls the database stays awake and keeps using credit. The first request to a sleeping service waits for a cold boot and may get a 502 error. Railway gives no wake time. Sources: [Railway Free plan](https://docs.railway.com/pricing/free-plan), [Railway serverless](https://docs.railway.com/reference/app-sleeping).
- **What $5 buys.** Usage is billed per minute at $10 per GB of memory per month and $20 per vCPU per month. Railway's own example: $5 covers about 500 MB of memory around the clock, or 0.25 vCPU around the clock. When the $5 is used up, services stop until the next billing cycle. Sources: [Railway plans](https://docs.railway.com/reference/pricing/plans), [Railway Free plan](https://docs.railway.com/pricing/free-plan).
- **Trial.** A new account gets a 30-day trial with a one-time $5, up to 1 GB of memory per service, and no sleeping. Cron jobs are included. The trial ends after 30 days or when the $5 is spent, and services then stop until the account moves to the Free plan or upgrades. An account not verified through GitHub gets restricted outbound network access. Source: [Railway free trial](https://docs.railway.com/reference/pricing/free-trial).

## Fly.io

- **No card.** A new account gets a one-time $1 credit that expires after 7 days. Every machine is stopped after 5 minutes of continuous running, including workers. Source: [Fly.io free plan](https://docs.fly.io/about/free-trial).
- **With a card.** $5 of usage each month, up to 3 machines. If usage passes $5, the account moves to a paid plan and the whole month is billed from the first cent. Source: [Fly.io free plan](https://docs.fly.io/about/free-trial).
- **Prices.** The smallest machine (shared CPU, 256 MB) costs $2.19 a month running all the time. Managed Postgres starts at $4 a month. Source: [Fly.io pricing](https://docs.fly.io/about/pricing).

## Koyeb

- **What is free.** One free web service per organisation with 512 MB of memory and 0.1 vCPU, in Frankfurt or Washington, D.C. It cannot be used as a worker service. Sources: [Koyeb pricing FAQ](https://www.koyeb.com/docs/faqs/pricing), [Koyeb instances](https://www.koyeb.com/docs/reference/instances).
- **Sleep.** The free instance scales to zero after 1 hour with no traffic. This cannot be turned off. Waking takes 1 to 5 seconds. Source: [Koyeb scale to zero](https://www.koyeb.com/docs/run-and-scale/scale-to-zero).
- **Postgres.** One free database with 1 GB of storage and only 5 hours of compute time a month. It sleeps after 5 idle minutes. Source: [Koyeb databases](https://www.koyeb.com/docs/databases).
- **Card.** Required. Koyeb places a $29 hold that is released after 7 to 21 days. Source: [Koyeb pricing FAQ](https://www.koyeb.com/docs/faqs/pricing).

## Cloudflare Workers (Free plan)

A Worker is a small function that runs on Cloudflare's network. It does not sleep.

- **Limits.** 100,000 requests a day, 10 milliseconds of CPU time per request, 50 outgoing requests per run, 128 MB of memory. Time spent waiting on the network does not count as CPU time. After the daily limit, requests get error 1027. Source: [Workers limits](https://developers.cloudflare.com/workers/platform/limits/).
- **Cron Triggers.** The finest schedule is every minute. The Free plan allows 5 cron triggers per account, 10 ms of CPU and 15 minutes of wall-clock time per run. A changed schedule can take up to 15 minutes to take effect. Sources: [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/), [Workers limits](https://developers.cloudflare.com/workers/platform/limits/).
- **Queues.** Available on Free: 10,000 operations a day, messages kept 24 hours, delivery delay up to 24 hours. Sources: [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/), [Queues limits](https://developers.cloudflare.com/queues/platform/limits/).
- **Hyperdrive.** This is Cloudflare's connection pooler for an outside Postgres. Free: 100,000 queries a day and about 20 connections to the database. Sources: [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/), [Hyperdrive limits](https://developers.cloudflare.com/hyperdrive/platform/limits/).
- **Next.js.** Next.js runs on Workers through the OpenNext adapter, which supports route handlers and `after`. Its page says Windows is not fully supported for development. Source: [OpenNext for Cloudflare](https://opennext.js.org/cloudflare).
- **Prisma.** Prisma on Workers needs a driver adapter (for example `@prisma/adapter-pg` with the `nodejs_compat` setting, or the Neon adapter). Source: [Prisma on Cloudflare](https://www.prisma.io/docs/orm/prisma-client/deployment/edge/deploy-to-cloudflare).
- **Pages disagree on size.** Prisma's page says the Free plan limits a Worker to 3 MB. Cloudflare's own limits page says 64 MiB uncompressed on both plans with no compressed limit. Cloudflare owns this number, so its page is the one to trust.

## Neon (Free plan)

- **What is free.** No card. Per project: 100 compute-unit hours a month, 1 GB of storage, 5 GB of data transfer a month. Sources: [Neon plans](https://neon.com/docs/introduction/plans), [Neon pricing](https://neon.com/pricing).
- **Suspends when idle.** The database suspends after 5 minutes with no active queries. On the Free plan this cannot be changed or turned off. It wakes on the next query in a few hundred milliseconds, and that first connection is slower than later ones. Session state such as advisory locks and LISTEN subscriptions is lost on suspend. Sources: [Scale to zero](https://neon.com/docs/introduction/scale-to-zero), [Compute lifecycle](https://neon.com/docs/introduction/compute-lifecycle), [Connection latency](https://neon.com/docs/connect/connection-latency).
- **The allowance and an always-awake database.** At the 0.25 compute-unit size, 100 compute-unit hours is 400 hours awake, which is 16.7 days. A worker that queries more often than every 5 minutes keeps the database awake all day. When the allowance is used up, the database is suspended until the next billing period and connections fail. Source: [Neon plans](https://neon.com/docs/introduction/plans). The 400-hour figure is arithmetic from that page.
- **Connections and pooling.** At 0.25 compute units Postgres allows 112 direct connections. Neon offers a built-in pooler (add `-pooler` to the host name) that accepts up to 10,000 client connections. The pooler works per transaction, so session advisory locks, LISTEN/NOTIFY and session-level SET do not work through it. Source: [Neon connection pooling](https://neon.com/docs/connect/connection-pooling).
- **pg_cron.** Available, with schedules down to every second, but it only runs while the database is awake, so it cannot wake a suspended database. Source: [Neon pg_cron](https://neon.com/docs/extensions/pg_cron).
- **Prisma.** Neon's guide is written for Prisma 7 with the `@prisma/adapter-neon` adapter. The app uses the pooled address and migrations use the direct address. Neon suggests a 15-second connection timeout to ride out a cold start. Sources: [Neon Prisma guide](https://neon.com/docs/guides/prisma), [Connection latency](https://neon.com/docs/connect/connection-latency).

## Supabase (Free plan)

- **What is free.** 2 projects, 500 MB database size per project, a shared CPU with 0.5 GB of memory, 5 GB of data transfer. Sources: [Supabase pricing](https://supabase.com/pricing), [Supabase billing](https://supabase.com/docs/guides/platform/billing-on-supabase).
- **Pausing.** There is no short idle sleep. A free project may be paused after 7 days of low activity. Sources: [Supabase pricing](https://supabase.com/pricing), [Going into production](https://supabase.com/docs/guides/platform/going-into-prod).
- **Connections and pooling.** The free size allows 60 direct connections. A built-in pooler accepts 200 clients and holds 15 real connections by default. Source: [Compute and disk](https://supabase.com/docs/guides/platform/compute-and-disk).
- **Size limit.** Passing 500 MB does not make the database read-only straight away. It can lead to requests being refused with HTTP 402, judged on the average size over the billing period. Read-only mode starts at 95% of a 2 GB disk. Source: [Database size](https://supabase.com/docs/guides/platform/database-size).
- **Scheduling inside the database.** Supabase Cron (built on pg_cron) runs jobs from every second upward. A job can run SQL or make an HTTP request. The guidance is at most 8 jobs running at once and at most 10 minutes per job. Supabase's extension for HTTP calls from Postgres is pg_net, which sends a request only after the transaction commits, has a default timeout of 2 seconds, and handles up to 200 requests a second. The cron page does not name the extension it uses for HTTP, so the link between the two is an assumption. Sources: [Supabase Cron](https://supabase.com/docs/guides/cron), [pg_net](https://supabase.com/docs/guides/database/extensions/pg_net).
- **Prisma.** Use the session pooler (port 5432) for a long-running server. For functions that start and stop, use the transaction pooler (port 6543) with `pgbouncer=true` added, and a separate direct address for migrations. The plain direct connection needs IPv6. Source: [Supabase Prisma guide](https://supabase.com/docs/guides/database/prisma).

## Other options looked at

- **Northflank.** The free Sandbox has 2 services, 2 jobs and 1 database, and the pricing page says services are always on. A payment method is required. Source: [Northflank pricing](https://northflank.com/pricing).
- **Prisma Postgres.** Free, no card: 200,000 operations a month and 2 GB of storage. When the operations are used up, the database stops accepting queries until the next month. A worker polling every 5 seconds makes about 518,000 queries in 30 days, which is over the limit (arithmetic, assuming one operation per poll). Source: [Prisma pricing](https://www.prisma.io/pricing).
- **Aiven.** Free Postgres with no card and no time limit, but Aiven may power off a free service that shows no activity. Its Developer tier lists a limit of 20 connections and no pooling. Source: [Aiven free plan](https://aiven.io/docs/platform/concepts/free-plan).
- **Oracle Cloud Always Free.** Free virtual machines (2 small AMD machines, plus Arm machines totalling 2 CPUs and 12 GB). There is no free managed Postgres, so Postgres would be self-installed. Oracle may reclaim a machine whose CPU, network and memory use all stay under 20% for 7 days. Source: [Oracle Always Free resources](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm).
- **Google Cloud Run.** The monthly free amount covers an always-running instance only up to about 0.09 of a CPU, so an always-on worker does not fit. Source: [Cloud Run pricing](https://cloud.google.com/run/pricing).
- **Netlify.** Scheduled functions exist on all plans but one run is limited to 30 seconds. Source: [Netlify scheduled functions](https://docs.netlify.com/build/functions/scheduled-functions/).

## Free timers that can call a worker function

A timed worker needs something to call it. These are the free callers found.

| Timer | Shortest interval | Catch |
| --- | --- | --- |
| Vercel Schedules (Hobby) | 15 minutes | Start time spread over 15 minutes; 5,000 runs per period; beta |
| Vercel Cron Jobs (Hobby) | Once a day | Legacy |
| Supabase Cron | 1 second | Only if the database is Supabase |
| Neon pg_cron | 1 second | Only runs while the database is awake |
| Cloudflare Cron Trigger | 1 minute | 10 ms CPU and 50 outgoing requests per run |
| cron-job.org | 1 minute | 30 s timeout; disabled after more than 25 failures in a row; a third party outside the stack. Source: [cron-job.org FAQ](https://cron-job.org/en/faq/) |
| GitHub Actions schedule | 5 minutes | Runs can be delayed or dropped under load. In a private repository each job is rounded up to a whole minute against the monthly allowance. Sources: [workflow triggers](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows), [Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions), [runner pricing](https://docs.github.com/en/billing/reference/actions-runner-pricing) |
| Upstash QStash | Not stated | 1,000 messages a day and 10 schedules on the free plan. Source: [QStash pricing](https://upstash.com/pricing/qstash) |

## Combinations that fit

Each one lists what is known to go wrong against the reviewers' tests. No choice is made here.

### A. Vercel for receiver and worker function, Supabase for Postgres and the timer

The receiver is a Vercel function. The worker is another Vercel function that Supabase Cron calls every few seconds.

- No part sleeps on a short timer.
- A burst of 100 requests may start several function instances, each with its own connections. The Supabase pooler holds 15 real connections by default and accepts 200 clients.
- The pg_net call gives up after 2 seconds by default, so the worker function must not depend on that caller waiting for it.
- pg_net keeps its request records in tables that are lost in a crash, so a missed tick is possible.
- Whether Supabase Cron is included in the Free plan is not stated on the pages read.
- The worker function may run 300 seconds at most.

### B. Vercel for receiver and worker function, Neon for Postgres, plus a timer

Same shape as A with Neon as the database.

- After 5 idle minutes the next query waits a few hundred milliseconds for Neon to wake. That is inside Shopify's 5 seconds and GitHub's 10 seconds.
- With Vercel Schedules as the timer, a failed delivery waits up to roughly 15 to 30 minutes for the next run, so a reviewer who makes the receiving app recover would wait that long to see the retry.
- With a faster timer (cron-job.org or a Cloudflare Cron Trigger every minute), Neon never suspends and uses 6 compute-unit hours a day. The 100-hour monthly allowance then lasts 16.7 days, and development work in the same month draws on it too. Once it is used up, the database stops and the receiver cannot save events.
- Neon's own pg_cron cannot be the timer, because it stops when the database suspends.

### C. Vercel for the receiver, an always-on worker process elsewhere, Supabase or Neon for Postgres

The worker is a long-running Node process that polls the database.

- **Vercel Daemons:** no card, same platform, but in beta, and one 1 GiB instance uses the Hobby quota in 17.5 days of a calendar month, after which it is stopped until the first of the next month.
- **Railway Free plan:** no card. The worker never sleeps because it polls, so it draws on the $5 a month continuously; services stop when the credit is gone.
- **Fly.io:** a 256 MB machine at $2.19 a month fits inside $5, but a card is required, and without one the machine is stopped after 5 minutes.
- **Northflank:** always on, but a card is required.
- **Render and Koyeb** cannot do this for free: neither allows a free worker.
- With Neon as the database, the polling worker keeps it awake and the 16.7-day limit from B applies.

### D. Everything on Railway

Receiver, worker and Postgres as the 3 allowed services.

- All three stay awake because of the polling, so all three draw on the $5. Spread over 14 days, $5 pays for about 1 GB of memory in total with no CPU use (arithmetic from Railway's rates). The real memory use of the three services has not been measured.
- If the credit runs out inside the 14 days, every service stops.
- The Postgres volume is limited to 0.5 GB.
- A new account could instead use the 30-day trial, which does not sleep, with a one-time $5.

### E. Render free web service running receiver and worker in one process, with an outside Postgres

- The service sleeps after 15 minutes without inbound traffic and takes about a minute to wake. A webhook arriving then misses Shopify's 5-second and GitHub's 10-second deadlines. The worker loop also stops while asleep, so retries stop.
- A timer that calls the service every few minutes keeps it awake, and 750 hours a month is enough for one service. Render's pages do not say whether this is allowed.
- Render may restart a free service at any time.
- Using Render's own free Postgres adds a hard end date: 30 days after creation.

### F. Koyeb free web service running receiver and worker in one process, with an outside Postgres

- A card is required.
- The service sleeps after 1 hour without traffic and wakes in 1 to 5 seconds. The top of that range reaches Shopify's 5-second limit.
- 0.1 vCPU is shared by the receiver, the worker and the dashboard. How it handles 100 events in 10 seconds has not been measured.

### G. Cloudflare Workers for receiver and a cron worker, with an outside Postgres through Hyperdrive

- Nothing sleeps and the cron runs every minute.
- Each request and each cron run gets 10 ms of CPU and 50 outgoing requests. Whether a Next.js route with Prisma fits in 10 ms has not been measured.
- One cron run can make at most 50 outgoing requests, counting both database calls and deliveries.
- It changes the stack: Prisma needs a driver adapter and Next.js needs the OpenNext adapter.

## Unverified or unclear

- Vercel publishes no cold start time for functions, and no page read says whether a Hobby function is ever slow on its first request.
- Vercel's fair-use page was not read, so any rule there about what a Hobby project may be used for is unchecked.
- Vercel Schedules, Queues and Daemons are all in beta, and the Schedules page says its limits may change.
- Whether Supabase Cron and pg_net are included in the Supabase Free plan is not stated on the pages read.
- Whether a card is needed to sign up for Vercel, Supabase, Render, Cloudflare, Oracle and GitHub Actions is not stated on the pages read.
- That Supabase Cron makes its HTTP calls through pg_net, and so inherits the 2-second timeout, is assumed and not stated on the cron page.
- Neon's smallest compute size on the Free plan is not stated on the plans page. The 0.25 figure comes from the connection pooling page's table.
- Neon does not say whether a pg_cron job counts as activity that keeps the database awake.
- Railway gives no wake time for a sleeping service, and the default connection limit of its Postgres was not found.
- The CPU share of a Render free web service is not on the pages read.
- Whether Render permits keeping a free service awake with regular outside requests is not stated.
- Koyeb's databases page lists the 5 compute hours as a monthly figure, and no page read says what happens when they are used up.
- Stripe publishes no reply deadline in seconds.
- GitHub's page does not say whether failed deliveries are retried automatically.
- Nothing here was measured. Memory use on Railway, speed on 0.1 vCPU, and CPU time on Cloudflare are all open until tested.
- Deno Deploy was not checked.
