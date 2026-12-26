# Catchup

Services like Stripe, Shopify and GitHub tell your app that something happened by sending it a webhook, an HTTP request with the event in its body. If your app is down at that moment, the event can be lost. [Catchup](https://trycatchup.cloud) is a webhook relay that sits in between. It persists each event, delivers it to your apps at least once, and retries when an app is down.

## Riya's problem

Riya is an engineer at a small online store. Her server was down for 20 minutes last night, and this morning a customer wrote in: they paid, but the order never arrived.

I think her real problem is the morning after. She has no record of which webhooks she missed, which customers are affected, or how to replay them. The most important thing she needs to do is find out if anything needs her, and fix it. So the first screen opens with one sentence, such as "Nothing needs you." or "2 events need you."

## How people solve this today

Without a tool, Riya depends on each sender's own retry policy. Stripe retries for up to 3 days, Shopify 8 times over 4 hours, and GitHub never retries.

Hookdeck, Svix Ingest and Convoy persist events and retry them. I tested Hookdeck on its default settings with a simulated 20-minute outage. Its retry limit is per event, so 9 of 31 events used up their retries before the app came back, and they stayed failed until I replayed them by hand. It sent three alert emails in the first minute, then none when events got stuck or the outage ended. I only read the docs for Svix Ingest and Convoy.

Catchup tracks the health of the app instead of counting retries per event. So during an outage events wait, and they don't use up their retries.

## A short outage fixes itself

Riya should not have to do anything after 20 minutes of downtime. Catchup commits every event to Postgres before it acknowledges the sender with a 200, so nothing is lost while her server is down.

A failed delivery is retried with backoff, after 10 seconds, 1 minute, 5 minutes and 30 minutes. After 3 failures in a row from one sender, Catchup stops sending that sender's events to the app and holds them. It checks the app once a minute at first, for up to 3 days. When one event gets through, it sends the rest by itself, oldest first.

Take last night as the example. A customer paid while her server was down, so Catchup held that payment event. Her server came back after 20 minutes. Within about a minute, Catchup delivered the event and the order went through.

In the morning Riya opens the dashboard and reads "Nothing needs you." Below that, one line tells her how many events waited during the outage and that all of them were delivered.

By default, she hears about an outage only if the app is still failing after 30 minutes. She gets one email then, and another when it works again. If one event keeps failing while others get through, Catchup stops after 5 attempts, marks it stuck (the dead-letter state) and tells her.

## What I added

When an app starts failing, Catchup correlates the outage with the last merge to the main branch: "Code merged 2 minutes before this started: 'fix refund rounding' by arjun-dev. It may be related."

I chose this because the first thing Riya asks in an outage is which pull request or commit caused it. GitHub sends a `push` webhook every time code is merged, and those events already pass through Catchup. So Catchup can often point at the likely root cause before she starts looking. Riya picks the app's repository once. Anyone can try it with sample events, without connecting a real account.

These are the other ideas I weighed for the extra feature and did not pick:

- **Search by customer.** It is in the product, but it is not new. Hookdeck's search can already find an event by customer ID.
- **An LLM that explains a failure.** A plain rule can already say that every delivery got a 500 error.
- **An alert when a sender goes quiet.** A shop is quiet at night, so any threshold would be a guess.
- **Asking Stripe or GitHub for missed events.** It needs an API key to Riya's account, so nobody could try it without one.

I also added rate limit handling. When an app answers 429 Too Many Requests and says how long to wait in a `Retry-After` header, Catchup waits that long, up to 30 minutes, instead of retrying into the limit. The dashboard and the email then say the app is rate limited, not failing, and show when the next try is. A test app can be switched to "Rate limited" to see this.

## Look and feel

I wanted a screen Riya understands at first sight on a bad morning. So the UI is minimal. Each page has few words, and color is used only to encode state.

The AI's first version was three different layouts, and none was right alone. From one I took the top: one headline that says whether anything needs her, with the call to action right next to it. From another I took the table: every app in view, with a 24-hour timeline bar, like a status page, that shows when an app was failing. I dropped the third.

After that I kept iterating on the same screen. The blocks of text under the headline became short rows, and I chose the typeface, the greys and the three status colors on purpose. I also turned down three restyles that would have changed the whole screen.

## What I would build next

One gap is left. If Catchup itself is down when a sender calls, it can't persist the event. Stripe and Shopify retry later, but GitHub never does, so that event is lost.

I would close it in two steps.

First, high availability. Today the receiver runs in one region and Postgres is a single instance, so each is a single point of failure. I would run the receiver in more than one region, and add a standby replica of the database with automatic failover.

Second, catch what still slips through. Stripe and GitHub each keep their own list of what they sent, Stripe for 30 days and GitHub for 3. I would have Catchup read those lists, find every event it never saved, and fetch it. Riya would connect each account once with a read-only API key.

To check that it works, I would switch Catchup off, have GitHub send 10 events, and switch Catchup back on. GitHub will not retry them, so Catchup has to find them in GitHub's list and fetch them itself. It works if all 10 then reach Riya's app without anyone pressing a button.
