# Architecture

Catchup sits between the services that send webhooks (Stripe, Shopify, GitHub) and the apps that need them, such as Riya's server. It is two programs. The **receiver**, a small Vercel function, takes each webhook and saves it in Postgres before it answers "received". The **worker**, one Node process on Railway, delivers the saved event to each app. Events are still saved while the worker is down.

## The system

```mermaid
flowchart TB
  S["Senders<br/>Stripe, Shopify, GitHub"]
  U["Owner's browser"]

  subgraph V["Vercel, one region"]
    R["Receiver<br/>serverless function"]
    D["Dashboard<br/>Next.js 16, React 19, Tailwind"]
  end

  C["Clerk<br/>sign-in"]

  subgraph DB["Supabase"]
    PB["Connection pooler<br/>transaction mode"]
    P[("Postgres<br/>events, tries and the<br/>pg-boss job queue")]
  end

  subgraph RW["Railway"]
    W["Worker<br/>one Node process, pg-boss"]
  end

  subgraph AP["Apps that get the events"]
    A["Your server<br/>such as Riya's"]
    T["Test app<br/>on Vercel, plays your server"]
  end

  E["Resend<br/>email"]

  S -->|"POST webhook"| R
  U --> D
  U -->|"sign-in"| C
  R -->|"save, then 200"| PB
  D --> PB
  PB --> P
  P -->|"jobs, woken by LISTEN/NOTIFY"| W
  W -->|"POST event"| A
  W -->|"POST event"| T
  W -->|"alert email"| E
```

The receiver and the worker carry the events. Two more programs sit beside them: the dashboard, where the owner sees and re-sends events, and the test app, which stands in for a real server. All four are TypeScript on Node 22 in one pnpm workspace, and they share one `database` package (Prisma 7), so the schema and the rules live in one place. Postgres is the only store. The worker runs on Railway because it has to stay running, which a serverless function can't.

## An event's path

```mermaid
sequenceDiagram
  participant S as Sender
  participant R as Receiver
  participant P as Postgres
  participant W as Worker
  participant A as App
  S->>R: POST the event
  R->>P: Save event, deliveries and jobs in one transaction
  R-->>S: 200, only after the commit
  P-->>W: NOTIFY that a job is ready
  W->>P: Save the try as started
  W->>A: POST the same body
  A-->>W: Reply, or nothing for 10 seconds
  W->>P: Save the result and finish the job
```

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

I planned for 100 events in 10 seconds, so 100 times that is about 1,000 a second. There was no load test, so the numbers below are arithmetic.

1. **The worker falls behind.** If apps answer in 200 ms, 33 open requests deliver at most 165 events a second. Accepted events are safe but arrive late. I would raise the limits and run several workers. The limit per app is counted in the worker's memory today, so that count has to move into Postgres first.
2. **Database connections run out.** The receiver, dashboard and test app share 15. A save that can't finish in 4.5 seconds is answered with a 503, and the sender has to send again. I would first share each connection between requests (transaction pooling) and save several events in one transaction. A larger database comes after that.
3. **Storage fills up.** Events are never deleted, and the current plan holds 500 MB. I would move old events to cheaper storage.

I would not start with Kafka. Every delivery needs its own state, retry time and history, and those rows would still live in Postgres. Kafka becomes worth adding when a load test shows that Postgres itself is the limit, or when events must still be accepted while Postgres is down.

Kafka would sit right behind the receiver. The receiver appends each event to a Kafka topic and answers 200 once Kafka confirms. A consumer then copies the events into Postgres, and the worker delivers them as it does today. Accepting an event becomes an append to a log, which is faster than an insert and still works while Postgres is down. The cost is a delay before an event shows in the dashboard, and one more system to run.
