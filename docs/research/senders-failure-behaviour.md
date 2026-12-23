# How Stripe, Shopify and GitHub behave when a delivery fails

All three senders treat a slow reply or an error reply as a failed delivery, but they recover very differently. Stripe keeps retrying on its own for up to three days. Shopify retries on its own for four hours and can then delete the subscription. GitHub does not retry on its own at all.

Every page below was read on 2026-12-23. Only official pages were used: `docs.stripe.com`, `support.stripe.com`, `shopify.dev`, `help.shopify.com`, `docs.github.com`, and the public source files of the GitHub docs in `github.com/github/docs`.

Two terms used throughout:

- A **delivery** is one HTTP request from the sender to our URL. One event can produce several deliveries when the sender retries.
- An **HMAC signature** is a code the sender computes from the request body and a shared secret. The receiver computes the same code and compares. If they match, the body really came from the sender and was not changed on the way.

## Summary

| | Stripe | Shopify | GitHub |
| --- | --- | --- | --- |
| Reply deadline | Not published as a number. The docs only say to reply quickly. | 5 seconds for the whole request, and 1 second to open the connection. | 10 seconds on GitHub.com. |
| What counts as success | Any 2xx status. A redirect (3xx) counts as a failure. | Any status in the 200 range. A redirect (3xx) counts as a failure. | A 2xx status. 4xx and 5xx are failures. How 3xx is treated is unclear. |
| Automatic retries | Yes. Up to 3 days with growing gaps in live mode. In a sandbox, 3 times over a few hours. | Yes. 8 times over 4 hours with growing gaps. | None. A failed delivery is retried only if someone asks for it, by hand or through the API, within 3 days. |
| Endpoint turned off | Yes. After "several days" of failures Stripe stops sending and disables the endpoint. | Yes for some subscriptions. After 8 failures in a row, a subscription made through the Admin API or in the store admin is deleted. One made in the app's config file is not. | Not for failed deliveries, as far as the docs say. |
| ID that stays fixed across retries | `id` in the JSON body (for example `evt_...`). | `X-Shopify-Webhook-Id` header. | `X-GitHub-Delivery` header. |
| Signature | `Stripe-Signature` header. HMAC-SHA256 over the timestamp, a dot, and the raw body. Stripe's libraries reject a timestamp older than 5 minutes by default. | `X-Shopify-Hmac-Sha256` header. HMAC-SHA256 over the raw body, base64 encoded. No timestamp. | `X-Hub-Signature-256` header. `sha256=` followed by the HMAC-SHA256 of the body in hex. No timestamp. |
| Order of delivery | No promise. | No promise. | No promise. |

## Stripe

**Reply deadline and success.** Stripe does not publish a number of seconds. The webhooks guide says the endpoint must return a 2xx status quickly, before any slow work, and its status table lists a timed-out reply as a failure without saying how long Stripe waits ([Receive Stripe events in your webhook endpoint](https://docs.stripe.com/webhooks), sections "Create a handler" and "Fix HTTP status codes"). The same table says a 3xx redirect is treated as a failure, and that 4xx, 5xx, a failed connection and a TLS error are failures too. Stripe needs TLS 1.2 or higher.

**Retries.** In live mode Stripe keeps trying to deliver an event for up to three days, with the gap between tries growing each time (this is called exponential backoff). For events made in a sandbox (Stripe's test environment) it retries three times over a few hours. The exact gaps and the number of tries are not published, but the time of the next try is shown per event in the dashboard ([Receive Stripe events](https://docs.stripe.com/webhooks), section "Automatic retries"; the same text is on [How events work](https://docs.stripe.com/events/how-events-work)).

**Manual recovery.** A person can resend one event from the dashboard for up to 15 days after it was created, or with the Stripe command line tool for up to 30 days ([Receive Stripe events](https://docs.stripe.com/webhooks), section "Manual retries"). The events list API returns events from the last 30 days and can be filtered to ones that were not delivered ([Manage webhook endpoints](https://docs.stripe.com/events/manage-webhook-endpoints), section "Process undelivered events"). Resending by hand does not stop the automatic retries. Only a 2xx reply to the retry does.

**Turning the endpoint off.** A Stripe support article says that when an endpoint has not answered, or has answered with errors, for "several days", Stripe stops trying and disables the endpoint in the webhook settings ([Why is Stripe trying to reach my webhook endpoints?](https://support.stripe.com/questions/why-is-stripe-trying-to-reach-my-webhook-endpoints)). The article gives no exact number of days. The developer docs no longer describe this. They only say that while an endpoint is disabled Stripe sends it nothing, and that events made during that time are not sent later ([Manage event destinations](https://docs.stripe.com/workbench/event-destinations), section "Configure an existing event destination"). How the owner is told is unverified: see the last section.

**Fixed ID.** Each event has an `id` in the JSON body, described as its unique identifier ([The Event object](https://docs.stripe.com/api/events/object)). Stripe says an endpoint can receive the same event more than once and tells developers to record the event IDs they have handled and skip any they have seen ([Receive Stripe events](https://docs.stripe.com/webhooks), section "Handle duplicate events"). The lead from the earlier search is confirmed. There is a second kind of repeat: Stripe can sometimes create two separate events for the same change, each with its own `id`. For those, Stripe says to compare the ID of the object inside `data.object` together with the event type.

**Signature.** Every delivery carries a `Stripe-Signature` header with comma-separated parts, including `t=` (a timestamp in seconds) and one or more `v1=` signatures ([Receive Stripe events](https://docs.stripe.com/webhooks), section "Verify webhook signatures manually"). To check it:

1. Join the `t` value, a dot, and the exact request body.
2. Compute HMAC-SHA256 of that string with the endpoint's signing secret (it starts with `whsec_`) as the key.
3. Compare the result with every `v1` value using a constant-time comparison. One match is enough.
4. Reject the request if the timestamp is too old.

Facts that matter for a relay:

- The body must be the exact bytes Stripe sent. Parsing it to JSON and writing it out again breaks the check.
- Stripe's libraries allow 5 minutes between the timestamp and the current time by default. The allowed gap can be changed.
- Stripe makes a new timestamp and a new signature for every delivery attempt. A retry of the same event therefore has a different header.
- There can be more than one `v1` value. This happens for up to 7 days after the signing secret is changed, while the old and new secrets are both active.
- The header can also contain `v0`, `secret`, `destination` and `payload` parts. They are not signed and must be ignored when checking.

**Order.** Stripe does not promise to deliver events in the order they happened. It also says not to use the `created` field to work out order, because it is in whole seconds and two events can share a value ([Receive Stripe events](https://docs.stripe.com/webhooks), section "Event ordering").

**Two payload formats.** Stripe sends either "snapshot" events (the full object in the body) or "thin" events (only the event type, the event ID and the ID of the related object). Both carry the event `id` ([How events work](https://docs.stripe.com/events/how-events-work), section "Event formats").

## Shopify

Shopify's developer docs describe webhooks owned by an app. A store can also create webhooks directly in its admin under Settings, then Notifications. Both are covered below, and the differences are called out.

**Reply deadline and success.** Shopify allows one second to open the connection and five seconds for the whole request. Only a status in the 200 range counts as success. Anything else, including a 3xx redirect, is an error ([Verify deliveries](https://shopify.dev/docs/apps/build/webhooks/verify-deliveries), section "HTTPS delivery considerations"; the five-second limit is repeated on [Troubleshoot webhooks](https://shopify.dev/docs/apps/build/webhooks/troubleshoot)). Shopify also checks the SSL certificate of the receiving server.

**Retries.** When there is no reply or an error, Shopify retries 8 times over the next 4 hours ([Verify deliveries](https://shopify.dev/docs/apps/build/webhooks/verify-deliveries), section "Retries and failures"). The gap before the next try grows after each failure, and after the last failure Shopify stops trying for that delivery ([Troubleshoot webhooks](https://shopify.dev/docs/apps/build/webhooks/troubleshoot)). The exact gaps are not published. The lead from the earlier search is confirmed.

**Removing the subscription.** This depends on how the subscription was made:

- A subscription made through the Admin API (Shopify calls this "shop-specific") is deleted automatically after 8 failures in a row ([Verify deliveries](https://shopify.dev/docs/apps/build/webhooks/verify-deliveries)).
- A subscription declared in the app's configuration file (Shopify calls this "app-specific") is not deleted when it fails ([Manage subscriptions](https://shopify.dev/docs/apps/build/webhooks/subscribe), comparison table).
- A webhook made in the store admin is deleted automatically when the destination repeatedly returns a non-200 status. The page gives no number ([Creating webhooks, Shopify Help Center](https://help.shopify.com/en/manual/fulfillment/setup/notifications/webhooks)).

A deleted subscription gets no more deliveries until it is created again.

Which kind a single store ends up with depends on how its app was made. A custom app made today in Shopify's developer dashboard can declare its subscriptions in the config file, which are not deleted. An older custom app that was made in the store admin can only subscribe through the Admin API, which are deleted ([Manage subscriptions](https://shopify.dev/docs/apps/build/webhooks/subscribe), section "Custom apps").

**How the owner is told.** Warning emails go to the app's emergency developer email address ([Verify deliveries](https://shopify.dev/docs/apps/build/webhooks/verify-deliveries)). The Help Center page adds that the store owner gets an email when a webhook fails, but only for webhooks made by an app from the Shopify App Store or by a custom app ([Creating webhooks](https://help.shopify.com/en/manual/fulfillment/setup/notifications/webhooks)). App developers can also see failure rates and the last 7 days of individual deliveries in the developer dashboard ([Troubleshoot webhooks](https://shopify.dev/docs/apps/build/webhooks/troubleshoot)).

**Fixed ID.** Shopify sends two IDs in headers ([Delivery structure](https://shopify.dev/docs/apps/build/webhooks/delivery-structure), section "Headers"):

- `X-Shopify-Webhook-Id` identifies one delivery. A retry keeps the same value, even when the signature on the retry is different ([Verify deliveries](https://shopify.dev/docs/apps/build/webhooks/verify-deliveries), section "Ignoring duplicates"). This is the ID to use for spotting a repeat.
- `X-Shopify-Event-Id` is shared by all deliveries that came from the same action in the store. If two subscriptions fire for one action, each delivery has its own `X-Shopify-Webhook-Id` and both share the `X-Shopify-Event-Id`.

Both leads from the earlier search are confirmed. Shopify also says the same webhook can arrive more than once, for example after a network timeout. It recommends making the handling safe to run twice, and otherwise storing each `X-Shopify-Webhook-Id` and replying with success to one already seen.

**Signature.** Each delivery has an `X-Shopify-Hmac-Sha256` header. It is the HMAC-SHA256 of the raw request body, base64 encoded, with the app's client secret as the key ([Verify deliveries](https://shopify.dev/docs/apps/build/webhooks/verify-deliveries)). Facts that matter for a relay:

- The check needs the raw body, captured before anything parses it.
- There is no timestamp in the signature, so the check does not expire.
- The signature header on a retry can differ from the one on the first try, so the header has to be stored with each delivery and not reused from an earlier one.
- After the client secret is changed, Shopify can keep signing with the old secret for up to an hour. Shopify says to try the current secret first and fall back to the old one.
- Header names should be matched without regard to upper or lower case ([Delivery structure](https://shopify.dev/docs/apps/build/webhooks/delivery-structure)).
- Other headers worth keeping: `X-Shopify-Topic` (the event type), `X-Shopify-Shop-Domain` (the store), `X-Shopify-API-Version`, and `X-Shopify-Triggered-At` (when Shopify triggered the delivery).

**Order.** Shopify does not promise order, either within one event type or across event types for the same item. An update can arrive before the create. Shopify suggests using `X-Shopify-Triggered-At` or the `updated_at` field in the body to sort ([About webhooks](https://shopify.dev/docs/apps/build/webhooks)).

**Shopify's own advice on missed events.** Shopify says webhook delivery is not always guaranteed and recommends a periodic job that fetches recent changes from its API to fill gaps ([About webhooks](https://shopify.dev/docs/apps/build/webhooks)).

## GitHub

**Reply deadline and success.** The server should reply with a 2xx status within 10 seconds on GitHub.com. If it takes longer, GitHub closes the connection and counts the delivery as failed ([Best practices for using webhooks](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks), section "Respond within 10 seconds"). A 4xx or 5xx reply is recorded as a failure ([Troubleshooting webhooks](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/troubleshooting-webhooks), section "Invalid HTTP response"). The limit is 30 seconds only on GitHub Enterprise Server, the version companies host themselves, which does not apply here ([source file of the best practices page](https://github.com/github/docs/blob/main/content/webhooks/using-webhooks/best-practices-for-using-webhooks.md)).

**Retries.** GitHub does not redeliver a failed delivery on its own. The docs say so in plain words ([Handling failed webhook deliveries](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries)). The lead from the earlier search is confirmed. Recovery is up to the owner:

- Redeliver by hand from the webhook's settings page, or through the REST API. Both work only for deliveries from the past 3 days ([Redelivering webhooks](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/redelivering-webhooks)).
- GitHub suggests a script that runs on a schedule, lists recent deliveries through the API, picks the ones whose status is not `OK`, and asks for each to be redelivered ([Handling failed webhook deliveries](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries)). The API calls are `GET /repos/{owner}/{repo}/hooks/{hook_id}/deliveries` and `POST /repos/{owner}/{repo}/hooks/{hook_id}/deliveries/{delivery_id}/attempts` ([REST API for repository webhooks](https://docs.github.com/en/rest/repos/webhooks)).

**Turning the webhook off.** No GitHub page read says that GitHub disables a webhook because deliveries failed. The page on disabling covers only an owner turning it off by hand ([Disabling webhooks](https://docs.github.com/en/webhooks/using-webhooks/disabling-webhooks)). The one automatic case in the docs is unrelated to failures: a webhook made by an OAuth app is disabled if the organisation restricts that app ([Troubleshooting webhooks](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/troubleshooting-webhooks)). Since GitHub neither retries nor disables, nothing tells the owner about a failure. It only shows in the webhook's recent deliveries log.

**Fixed ID.** Each delivery has an `X-GitHub-Delivery` header holding a globally unique ID ([Webhook events and payloads](https://docs.github.com/en/webhooks/webhook-events-and-payloads), section "Delivery headers"). When a redelivery is requested, the header has the same value as the original ([Best practices](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks), section "Use the X-GitHub-Delivery header"). The lead from the earlier search is confirmed.

**Signature.** If the webhook has a secret, each delivery carries an `X-Hub-Signature-256` header. Its value is `sha256=` followed by the HMAC-SHA256 of the request body, written in hex, with the webhook secret as the key ([Validating webhook deliveries](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries); [Webhook events and payloads](https://docs.github.com/en/webhooks/webhook-events-and-payloads)). Facts that matter for a relay:

- The signature covers the body only. There is no timestamp, so the check does not expire.
- The body must be handled as UTF-8, because payloads can contain non-English characters.
- An older `X-Hub-Signature` header (SHA-1) is also sent for old integrations. GitHub recommends the SHA-256 one.
- The event type is in the `X-GitHub-Event` header, not in the body, so that header must be kept.
- Without a secret configured, GitHub sends no signature at all.

**Order.** GitHub may deliver webhooks in a different order from the order the events happened, and says to use the timestamps inside the payload to sort ([Troubleshooting webhooks](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/troubleshooting-webhooks), section "Webhooks deliveries are out of order").

**Other limits.** A payload larger than 25 MB is not delivered at all ([Webhook events and payloads](https://docs.github.com/en/webhooks/webhook-events-and-payloads), section "Payload cap"). During a surge GitHub may slow deliveries down, and a delivery can take a few minutes to appear ([Troubleshooting webhooks](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/troubleshooting-webhooks)).

## What this means for a relay

These follow from the facts above. Each one is a consequence, not something a sender's docs state about relays.

1. **The receiver has to reply in under 5 seconds, and should aim far lower.** Shopify's 5 seconds is the tightest published limit, with only 1 second to open the connection. GitHub allows 10 seconds. Stripe gives no number, so its limit cannot be assumed to be longer than Shopify's.
2. **The registered URL must answer directly with a 2xx.** Stripe and Shopify both count a redirect as a failure, so the URL given to them must be the final HTTPS address with a valid certificate.
3. **How long each sender covers a receiver outage on its own:**
   - Stripe: up to 3 days in live mode. After that, events can still be listed from the API for 30 days and resent by hand.
   - Shopify: 4 hours. After that the delivery is gone and has to be rebuilt by fetching data from Shopify's API. The subscription may also have been deleted and must be created again.
   - GitHub: nothing. Every delivery sent while the receiver is down is lost unless someone asks for a redelivery within 3 days.
4. **A long outage does lasting damage with two of the three.** Stripe disables the endpoint after several days, and Shopify deletes an API-made or admin-made subscription after 8 failures in a row. In both cases events stop arriving even after the receiver is back, until someone turns the endpoint on or recreates the subscription.
5. **An error reply only helps with Stripe and Shopify.** If the receiver cannot save an event, replying with a non-2xx status makes Stripe and Shopify try again later. With GitHub an error reply changes nothing, because GitHub will not try again either way.
6. **The key for spotting a repeat is different for each sender, and two of the three are in headers.** Stripe: `id` in the body. Shopify: `X-Shopify-Webhook-Id` header. GitHub: `X-GitHub-Delivery` header. The receiver must store request headers, not just the body.
7. **Repeats arrive even when nothing failed.** Stripe and Shopify both say the same event can be delivered more than once. A repeat that was already saved should get a success reply, which is what both senders recommend, so the sender stops retrying.
8. **The raw body must be stored byte for byte.** All three signatures are computed over the exact bytes sent. A body that was parsed and written out again will not pass the check.
9. **Stripe's signature has to be checked on arrival, and it does not survive a delay.** Stripe's libraries reject a timestamp older than 5 minutes by default, and each retry from Stripe has a new timestamp and signature. If the relay passes the original `Stripe-Signature` header on to one of Riya's apps more than 5 minutes after Stripe signed it, which will happen whenever an app has been down for longer than that, a standard Stripe check in that app fails. Shopify's and GitHub's signatures have no timestamp, so they can still be checked at any later time as long as the body and header are passed on unchanged.
10. **Secrets can overlap during a change.** Stripe can send several `v1` signatures for up to 7 days, and Shopify can sign with the old secret for up to an hour. A check that accepts only one secret will reject valid deliveries during those windows.
11. **Arrival order means nothing.** None of the three promises order, so the relay cannot promise Riya's apps the order in which things happened. The senders point to data inside the event for sorting: payload timestamps for GitHub, `X-Shopify-Triggered-At` or `updated_at` for Shopify. Stripe says not to rely on `created` and to fetch the current object from its API instead.
12. **The receiver must accept large bodies.** GitHub sends payloads of up to 25 MB.

## Unverified or unclear

- **Stripe's reply deadline in seconds.** Not stated on any Stripe page read. The docs only say "quickly".
- **Stripe's exact retry gaps and number of tries.** Not published. Only "up to three days" with growing gaps.
- **Stripe's warning email before it disables an endpoint.** Unverified. Third-party pages describe an email that names the date the endpoint will be disabled, but no Stripe page read on 2026-12-23 mentions it. The number of days before disabling is also not given beyond "several days", and that statement is on Stripe's support site, not in the developer docs.
- **Stripe: the same `id` on a retry.** No Stripe sentence says this word for word. It follows from Stripe telling developers to track event IDs to spot repeat deliveries.
- **Shopify: 8 tries in total, or 1 try plus 8 retries.** The two pages are worded differently. One says it "retries 8 times" after a failure, the other says it stops after 8 failed attempts. The exact gaps are not published. The changelog entry that announced the current schedule could not be opened (the page returned "not found").
- **Shopify: what counts towards "8 failures in a row".** The docs do not say whether one event that fails all its tries is enough to delete the subscription, or whether it counts separate events.
- **Shopify webhooks made in the store admin.** The Help Center page says only that they are signed with an ID unique to the store, and gives no reply deadline or retry count. Whether the 5 seconds and 8 retries apply to them in exactly the same way is unverified. The developer docs say the signing key is the app's client secret, which describes app-owned webhooks.
- **Shopify: which signature changes on a retry.** Shopify says retries keep the same `X-Shopify-Webhook-Id` even when their signatures change, but does not say which signature it means or why it changes.
- **Shopify "Events".** Shopify has a newer product called Events that uses header names without the `X-` prefix, such as `Shopify-Hmac-Sha256` and `Shopify-Webhook-Id`. It was not researched here. Everything above is about what Shopify now calls classic webhooks.
- **GitHub and 3xx replies.** Two official pages point different ways. The best practices page asks for a 2xx reply, and the troubleshooting page names only 4xx and 5xx as failures. The REST API page says its "success" filter covers status codes 200 to 399. Whether a redirect counts as a failed delivery is unclear.
- **GitHub disabling a webhook after failures.** No page says it does. This is an absence in the docs, not a statement from GitHub that it never happens.
- **GitHub repeats without a redelivery request.** The docs do not say whether GitHub can send the same delivery twice on its own.
- **Whether a retry has a byte-identical body.** None of the three senders says that the body of a retry or redelivery is exactly the same bytes as the first attempt. Spotting repeats should rely on the IDs above, not on comparing bodies.
