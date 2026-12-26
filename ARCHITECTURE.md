# Architecture

Catchup sits between the services that send webhooks (Stripe, Shopify, GitHub) and the apps that need them, such as Riya's server. It is two programs. The **receiver**, a small Vercel function, takes each webhook and saves it in Postgres before it answers "received". The **worker**, one Node process on Railway, delivers the saved event to each app. Events are still saved while the worker is down.

## The system

![The system: Stripe, Shopify and GitHub send webhooks to the receiver on Vercel, which saves them in Postgres on Supabase through the connection pooler. The worker on Railway takes its jobs from Postgres and sends each event to your server or the test app, and alert emails through Resend. The owner's browser opens the dashboard on Vercel and signs in with Clerk.](docs/system-design.png)

The receiver and the worker carry the events. They are deployed separately and never call each other. The queue in Postgres is the only link between them, so either one can be down without stopping the other. Two more programs sit beside them: the dashboard, where the owner sees and re-sends events, and the test app, which stands in for a real server. All four are TypeScript on Node 22 in one pnpm workspace, and they share one `database` package (Prisma 7), so the schema and the rules live in one place. Postgres is the only store. The worker runs on Railway because it has to stay running, which a serverless function can't.

## An event's path

![An event's path: the sender posts the event to the receiver, the receiver saves the event, its deliveries and its jobs in one transaction and answers 200 only after the commit. Postgres notifies the worker, the worker saves the try as started, posts the same body to the app, waits up to 10 seconds for a reply, then saves the result and finishes the job.](docs/event-path.png)

The job queue is [pg-boss](https://github.com/timgit/pg-boss), which keeps its jobs in Postgres. So an event and its jobs are saved in the same transaction (a transactional outbox), and a crash can't leave an accepted event without its jobs. Postgres `LISTEN/NOTIFY` wakes the worker.

A 2xx reply within 10 seconds means delivered. Anything else is retried with backoff, after 10 seconds, 1 minute, 5 minutes and 30 minutes. After 5 failed tries the delivery is stuck (the dead-letter state) until the owner re-sends it.

When an app answers 429 or 503 with a `Retry-After` header, the next try waits as long as the app asked, if that is longer than the usual wait and up to 30 minutes. After a 429 the pages say "Rate limited".

If 3 tries in a row fail from one sender to one app, Catchup stops sending on that route and holds its events. The worker keeps checking with one held event at a time, once a minute at first, for up to 3 days. When one gets through, all the others go out, oldest first.

## Data model

| Table      | One row is                                                           |
| ---------- | -------------------------------------------------------------------- |
| `Sender`   | A service that sends events                                          |
| `App`      | A server that gets events                                            |
| `Route`    | One sender going to one app, and whether it is paused                |
| `Event`    | One request from a sender, with its exact body and its headers       |
| `Delivery` | One event on one route: waiting, delivered, stuck or not sent        |
| `Try`      | One HTTP request for a delivery, and what came back                  |
| `Outage`   | One stretch of time in which an app was failing, and what it held up |

Every sender, app and event belongs to one `Account`.

## What happens if Catchup crashes in the middle of a delivery?

If Catchup's receiver crashes before the commit, the transaction rolls back and the sender gets no 200. Stripe and Shopify then send the event again. GitHub doesn't, so that event is lost.

If Catchup's worker crashes after sending to the app, the try is already saved as started. pg-boss gives the job out again after 20 seconds, and the event is sent again. The lost try uses up one of the 5, so an event that crashes the worker can't loop forever.

On a deploy the worker finishes its open requests before it stops (graceful shutdown). I redeployed it twice on the live site while 100 events were going to two slow apps, and each app got every event exactly once.

## Can an app receive the same event twice?

Yes, delivery is at least once. A repeat happens after a worker crash, when the app answers too late, when the owner re-sends an event, or when the sender sends it twice.

So the app's handler has to be idempotent. Its developer should save each event's ID in the same transaction as the work, and skip an ID that is already there. The ID to use is the sender's own: `id` in the body for Stripe, `X-Shopify-Webhook-Id` for Shopify, `X-GitHub-Delivery` for GitHub. For other senders, use our `Catchup-Event-Id` header, which is the same on every try.

## How do you stop one slow app from delaying the others?

The worker opens at most 3 requests to one app (a bulkhead) and 33 in total. An app with 100 events waiting still takes only 3 places, and the queue skips past it to the next app. An app that keeps failing is paused, which frees its places. No transaction is open while the worker waits for a reply.

The limit of this is 11 slow apps at the same moment. They fill all 33 places, and a healthy app has to wait. The fix is to raise the total. A request that waits for a reply costs the worker very little, so 33 is a cautious number. Past one worker I would run several, as described below.

## What breaks first at 100 times the traffic?

I planned for 100 events in 10 seconds, which is 10 a second. 100 times that is 10,000 events in 10 seconds, or 1,000 a second. I measured it with a load test (`tests/load.ts`, run with `pnpm test:load`) on my laptop against a local Postgres. The live hosts will give other numbers.

**The receiver broke first, between 100 and 200 events a second.** One receiver process kept a full processor core busy while Postgres mostly waited for it. The table shows how many events were accepted, with 11 apps that each answer in 200 ms.

| Sent per second | Sent in 10 s | 1 receiver | 2 receivers |
| --------------- | ------------ | ---------- | ----------- |
| 100             | 1,000        | 1,000      | 1,000       |
| 200             | 2,000        | 840        | 2,000       |
| 250             | 2,500        | 887        | 2,042       |
| 500             | 5,000        | 292        | 976         |
| 1,000           | 10,000       | 928        | 1,492       |

Every accepted event was saved and delivered exactly once. The others got a 503 or no connection, so the sender knows to send them again. Past the limit the numbers vary from run to run.

After the receiver, I expect these limits, in this order:

1. **Database connections.** On the live site Vercel starts more receivers by itself, and they share 15 connections behind a pooler in transaction mode. I have not measured this.
2. **The worker.** One worker delivered at most 126 events a second. Accepted events are safe but arrive late. I would run several workers, after moving the limit per app from the worker's memory into Postgres.
3. **Storage.** Events are never deleted, and the current plan holds 500 MB. I would move old events to cheaper storage.

To accept more events I would first save them in batches, several in one transaction, and then move to a larger database. A larger pool alone is no fix, because every connection still writes to the same Postgres. When one Postgres can't write fast enough, I would split the data by account (sharding) or put Kafka in front.

I would not start with Kafka, because each delivery's state, retry time and history would still live in Postgres. With Kafka, the receiver appends each event to a topic and answers 200 once Kafka confirms. A consumer copies the events into Postgres, and the worker delivers them as it does today. Accepting an event becomes an append to a log, which is faster than an insert and still works while Postgres is down. The cost is a delay before an event shows in the dashboard, and one more system to run.
