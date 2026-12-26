# Catchup

Services like Stripe, Shopify and GitHub tell your app that something happened by sending it an HTTP request, called an event. If your app is down at that moment, the event can be lost. [Catchup](https://trycatchup.cloud) sits in between. It saves each event, delivers it to your apps, and keeps trying when an app is down.

## Riya's problem

Riya is an engineer at a small online store. Her server was down for 20 minutes last night, and this morning a customer wrote in: they paid, but the order never arrived.

I think her real problem is the morning after. She doesn't know what she missed, who is affected, or how to get it back. The most important thing she needs to do is find out if anything needs her, and fix it. So the first screen opens with one sentence, such as "Nothing needs you." or "2 events need you."

## How people solve this today

Without a tool, Riya depends on each sender's own rules. Stripe retries for up to 3 days, Shopify 8 times over 4 hours, and GitHub never retries.

Hookdeck, Svix Ingest and Convoy save events and retry them. I tested Hookdeck on its default settings with a simulated 20-minute outage. It counts tries per event, so 9 of 31 events ran out of tries before the app came back and stayed failed until I pressed a button. It sent three emails in the first minute, then none when events got stuck or the outage ended. I only read the docs for Svix Ingest and Convoy.

Catchup watches the app instead of counting tries per event. So during an outage events wait, and they don't run out of tries.

## A short outage fixes itself

Riya should not have to do anything after 20 minutes of downtime. Catchup saves every event before it tells the sender "received", so nothing is lost while her server is down.

A delivery that fails is tried again after 10 seconds, then 1 minute, 5 minutes and 30 minutes. After 3 failures in a row from one sender, Catchup stops sending that sender's events to the app and holds them. It checks the app once a minute at first, for up to 3 days. When one event gets through, it sends the rest by itself, oldest first.

Take last night as the example. A customer paid while her server was down, so Catchup held that payment event. About a minute after her server was up again, Catchup delivered it and the order went through.

In the morning Riya opens the dashboard and reads "Nothing needs you." Below that, one line tells her how many events waited during the outage and that all of them were delivered.

By default, she hears about an outage only if the app is still failing after 30 minutes. She gets one email then, and another when it works again. If one event keeps failing while others get through, Catchup stops after 5 tries and tells her.

## What I added

When an app starts failing, Catchup shows the last code merged before it: "Code merged 2 minutes before this started: 'fix refund rounding' by arjun-dev. It may be related."

I chose this because the first thing Riya asks in an outage is which pull request or commit caused it. GitHub sends an event every time code is merged, and those events already pass through Catchup. So Catchup can often answer that question before she starts looking. Riya picks the app's repository once. Anyone can try it with sample events, without connecting a real account.

These are the other ideas I weighed for the extra feature and did not pick:

- **Search by customer.** It is in the product, but it is not new. Hookdeck's search can already find an event by customer ID.
- **AI that explains a failure.** A plain rule can already say that every delivery got a 500 error.
- **An alert when a sender goes quiet.** A shop is quiet at night, so I would be guessing how long is too long.
- **Asking Stripe or GitHub for missed events.** It needs a key to Riya's account, so nobody could try it without one.

## Look and feel

I wanted a screen Riya understands at first sight on a bad morning. So the app is minimal. Each page has few words, and color is used only to show what state something is in.

The AI's first version was three different layouts, and none was right alone. From one I took the top: one big sentence that says whether anything needs her, with the button to fix it right there. From another I took the table: every app in view, with a bar for the last 24 hours that shows when an app was failing. I dropped the third.

After that I kept improving the same screen. The blocks of text under the big sentence became short rows, and I chose the font, the greys and the three status colors on purpose. I also turned down three restyles that would have changed the whole screen.

## What I would build next

One gap is left. If Catchup itself is down when a sender calls, it can't save the event. Stripe and Shopify send it again later, but GitHub never does, so that event is lost.

I would close it in two steps.

First, make Catchup harder to take down. Today the receiver runs in one region and the database is one server. I would run the receiver in more than one region, and keep a second copy of the database that takes over when the first one fails (replication with failover).

Second, catch what still slips through. Stripe and GitHub each keep their own list of what they sent, Stripe for 30 days and GitHub for 3. I would have Catchup read those lists, find every event it never saved, and fetch it. Riya would connect each account once with a read-only key.

To check that it works, I would switch Catchup off, have GitHub send 10 events, and switch Catchup back on. GitHub will not send them again, so Catchup has to find them in GitHub's list and fetch them itself. It works if all 10 then reach Riya's app without anyone pressing a button.
