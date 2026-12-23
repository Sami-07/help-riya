# Can past events be fetched back from Stripe, Shopify and GitHub?

Research for issue #4. Every page below was read on 2026-12-23. Only official pages were used: docs.stripe.com, shopify.dev, help.shopify.com, docs.github.com and the GitHub changelog.

## The short answer

- **Stripe: yes.** Stripe keeps every event for 30 days and lets you list them, with the full body, through its API. It even has a filter for "events that were not delivered".
- **GitHub: yes, but only for 3 days.** GitHub keeps a log of each webhook delivery for 3 days. The API can list them, return the full body, and ask GitHub to send one again.
- **Shopify: no.** Shopify has no API that lists past webhook deliveries or sends one again. Its own advice is to re-read the orders (or other data) from its Admin API and work out what changed.

Two words used throughout:

- An **event** is the thing that happened (a payment succeeded, an order was created).
- A **delivery** is one attempt by the sender to POST that event to a URL. One event can have many deliveries.

## Summary table

| | Stripe | GitHub | Shopify |
| --- | --- | --- | --- |
| API that lists past events or deliveries | Yes. `GET /v1/events` lists events. | Yes. One endpoint per webhook lists its deliveries. | No. There is no API for past deliveries. |
| How far back | 30 days | 3 days | Not applicable. The delivery log in the dashboard covers 7 days and cannot be read by API. |
| Full payload or summary | Full event body | The list is a summary. A second call per delivery returns the full headers and body. | Not applicable |
| Re-delivery by API | No documented API endpoint. It can be done from the Dashboard (15 days) or the Stripe command-line tool (30 days). | Yes. `POST .../deliveries/{delivery_id}/attempts` | No |
| Does the sender retry on its own | Yes, for up to 3 days in live mode | No, never | Yes, 8 times over 4 hours |
| Credentials needed | A secret key with the `event_read` permission | A token with the repository "Webhooks" permission: read to list, write to re-deliver | For re-reading orders: an app on the store with `read_orders`, plus `read_all_orders` for orders older than 60 days |
| Rate limits | 100 requests per second in live mode, 25 per second per endpoint, plus a monthly cap on read requests | 5,000 requests per hour for a personal token, plus 900 "points" per minute | 100 cost points per second on a standard plan, with a 2,000 point bucket |

Sources for each cell are in the sections below.

## Stripe

### Listing past events

Stripe's API has an endpoint, `GET /v1/events`, that lists events going back up to 30 days. Each item in the list is a complete event object, the same shape Stripe sends to a webhook, including the snapshot of the payment or customer it is about. The page size is 1 to 100, with 10 as the default. Source: [List all events](https://docs.stripe.com/api/events/list).

The useful filters are:

- `delivery_success=false`, which returns events whose delivery is still pending or has failed.
- `types`, which takes up to 20 event names.
- `created`, which takes a date range.
- `ending_before` and `starting_after`, which take an event ID and are used to page through results.

Source: [List all events](https://docs.stripe.com/api/events/list).

A single event can also be fetched by its ID with `GET /v1/events/:id`, for the same 30 days. Source: [Events](https://docs.stripe.com/api/events).

One detail matters for a relay. The events in this list are formatted for the API version that was in force when the event was created, not for the version asked for in the request. Source: [List all events](https://docs.stripe.com/api/events/list).

### Stripe's own recovery recipe

Stripe publishes a recipe for exactly our case, an endpoint that was down and missed events. It says to call List Events with `ending_before` set to the last event that did arrive, `types` set to the events the endpoint listens for, and `delivery_success=false`. It then says to skip any event already handled, because the recovery script and Stripe's automatic retries can both bring the same event. Source: [Manage webhook endpoints, "Process undelivered events"](https://docs.stripe.com/events/manage-webhook-endpoints#process-undelivered-events).

The same page warns that Stripe still counts an event as undelivered after you process it by hand, so it keeps retrying. The endpoint must answer `200` when the retry arrives. Source: [Manage webhook endpoints](https://docs.stripe.com/events/manage-webhook-endpoints#process-undelivered-events).

### Retries and re-sending

- Stripe retries a failed delivery by itself for up to three days in live mode, waiting longer between each try. In a sandbox (Stripe's test environment) it retries three times over a few hours. Source: [How events work, "Automatic retries"](https://docs.stripe.com/events/how-events-work#automatic-retries).
- A person can re-send an event from the Stripe Dashboard for up to 15 days after it was created. Source: [How events work, "Manual retries"](https://docs.stripe.com/events/how-events-work).
- The Stripe command-line tool has `stripe events resend <event_id> --webhook-endpoint=we_...`, and its page says events from the last 30 days can be re-sent. Source: [Stripe CLI, events resend](https://docs.stripe.com/cli/events/resend).
- The API reference for events lists only two endpoints, retrieve and list. It shows no endpoint for re-sending. Source: [Events](https://docs.stripe.com/api/events).

The 15 days and the 30 days are on two different official pages and do not agree. See "Unverified or unclear".

### Dashboard log

The Events tab in Workbench (the developer area of the Stripe Dashboard) shows events from the last 13 months. Events under 15 days old show the full body and the delivery attempts, and can be re-sent. Events 16 to 30 days old show the full body only. Older events show a shortened summary. Source: [How events work, "Event retention"](https://docs.stripe.com/events/how-events-work#event-retention).

### Events that are never created

Stripe says that in rare cases it fails to create an event at all. Such an event cannot be delivered and does not appear in the Dashboard or in List Events. Stripe sends a separate "health" event that names the object affected, and the fix is to fetch that object directly. This feature is marked as a public preview. Source: [Manage webhook endpoints, "Handle event-generation failures"](https://docs.stripe.com/events/manage-webhook-endpoints#event-generation-failures).

### Credentials

Listing and retrieving events needs a secret key. Stripe lets you create a secret key that carries only chosen permissions (it calls this a restricted key, and it starts with `rk_`). The permission for `GET /v1/events` and `GET /v1/events/{id}` is `event_read`. Sources: [API permissions reference](https://docs.stripe.com/keys/permissions-reference), [Restricted API keys](https://docs.stripe.com/keys/restricted-api-keys).

Stripe recommends a restricted key over a full-access key when a key is handed to a third party. Source: [Restricted API keys](https://docs.stripe.com/keys/restricted-api-keys).

### Rate limits

- 100 requests per second in live mode and 25 per second in a sandbox, across the whole account.
- 25 requests per second for any single endpoint, unless stated otherwise.
- A separate cap on read requests: an average of 500 reads per transaction over a rolling 30 days, with a floor of 10,000 reads a month for every account.
- Going over returns HTTP `429`.

Source: [Rate limits](https://docs.stripe.com/rate-limits).

## GitHub

### Listing past deliveries

GitHub keeps a record of every delivery for each webhook, and the REST API exposes it. For a webhook on a repository the three endpoints are:

- `GET /repos/{owner}/{repo}/hooks/{hook_id}/deliveries` lists deliveries. It takes `per_page` (up to 100), a `cursor` for paging, and a `status` filter of `success` or `failure`.
- `GET /repos/{owner}/{repo}/hooks/{hook_id}/deliveries/{delivery_id}` returns one delivery.
- `POST /repos/{owner}/{repo}/hooks/{hook_id}/deliveries/{delivery_id}/attempts` asks GitHub to send that delivery again. It answers `202 Accepted`.

Source: [REST API endpoints for repository webhooks](https://docs.github.com/en/rest/repos/webhooks).

The same three exist for webhooks on an organization, under `/orgs/{org}/hooks/{hook_id}/deliveries`, and for the webhook of a GitHub App, under `/app/hook/deliveries`. Sources: [organization webhooks](https://docs.github.com/en/rest/orgs/webhooks), [GitHub App webhooks](https://docs.github.com/en/rest/apps/webhooks).

### Summary versus full payload

The list returns a summary of each delivery: its ID, a `guid`, the time, the HTTP status, the event name and whether it was a re-delivery. It does not include the body. The single-delivery endpoint adds the request headers and body that GitHub sent, and the response headers and body it got back. So recovering the bodies of N deliveries takes one list call per 100 deliveries plus N further calls. Source: [REST API endpoints for repository webhooks](https://docs.github.com/en/rest/repos/webhooks).

### How far back

Three days. GitHub's guides say that details of deliveries from the past 3 days can be viewed, and that deliveries from the past 3 days can be re-delivered. Sources: [Viewing webhook deliveries](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/viewing-webhook-deliveries), [Redelivering webhooks](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/redelivering-webhooks).

GitHub announced this limit on 17 October 2023. The same note says GitHub Enterprise Server, the version companies host themselves, keeps 7 days. Source: [GitHub changelog, 17 October 2023](https://github.blog/changelog/2023-10-17-webhook-delivery-logs-will-only-be-retained-for-3-days/).

### GitHub never retries by itself

GitHub states that it does not automatically re-deliver failed deliveries. A delivery counts as failed if the server is down or takes longer than 10 seconds to answer. Source: [Handling failed webhook deliveries](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries).

GitHub's suggested fix is a script on a schedule that lists recent deliveries, finds the failed ones, and asks for each to be sent again. Its example runs every 6 hours. It groups deliveries by `guid`, which stays the same across re-deliveries of one event, and re-sends only when no attempt for that `guid` succeeded. Source: [Automatically redelivering failed deliveries for a repository webhook](https://docs.github.com/en/webhooks/using-webhooks/automatically-redelivering-failed-deliveries-for-a-repository-webhook).

### A second, weaker route: the Events API

GitHub has a different API, `GET /repos/{owner}/{repo}/events`, that lists recent activity on a repository whether or not a webhook existed. It is a poor substitute:

- It returns at most 300 events, and only from the past 30 days.
- It is delayed by anywhere from 30 seconds to 6 hours, and GitHub says it is not built for real-time use.
- It covers 16 event types, such as pushes, pull requests and issues.

Sources: [REST API endpoints for events](https://docs.github.com/en/rest/activity/events), [GitHub event types](https://docs.github.com/en/rest/using-the-rest-api/github-event-types).

### Dashboard log

The webhook's settings page on github.com shows the same 3 days of deliveries with headers, body and response, and has a re-deliver button. Only a repository admin can use it for a repository webhook, and only an organization owner for an organization webhook. Sources: [Viewing webhook deliveries](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/viewing-webhook-deliveries), [Redelivering webhooks](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/redelivering-webhooks).

### Credentials

- **Repository webhook, fine-grained personal access token** (a token limited to chosen repositories and permissions): the repository "Webhooks" permission, read to list and get deliveries, write to re-deliver. Source: [Permissions required for fine-grained personal access tokens](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens).
- **Repository webhook, classic personal access token**: the `repo` scope. Source: [Automatically redelivering failed deliveries for a repository webhook](https://docs.github.com/en/webhooks/using-webhooks/automatically-redelivering-failed-deliveries-for-a-repository-webhook).
- **Organization webhook**: the organization "Webhooks" permission on a fine-grained token, or the `admin:org_hook` scope on a classic token, and the user must be an organization owner. Sources: [organization webhooks](https://docs.github.com/en/rest/orgs/webhooks), [Permissions required for fine-grained personal access tokens](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens).
- **GitHub App webhook**: a JWT, which is a short-lived token signed with the app's private key. Source: [GitHub App webhooks](https://docs.github.com/en/rest/apps/webhooks).

### Rate limits

- 5,000 requests per hour for a personal access token.
- 5,000 to 12,500 requests per hour for a GitHub App installed on an account.
- A second limit of 900 points per minute, where most `GET` requests cost 1 point and most `POST` requests cost 5.
- No more than 100 requests at the same time.

Source: [Rate limits for the REST API](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api).

## Shopify

### There is no API for past deliveries

None of Shopify's webhook pages describe a way to list past deliveries or to send one again. The API object for a webhook subscription holds only its settings (topic, address, format, filter, dates) and has no field for deliveries, attempts or failures. Sources: [WebhookSubscription object](https://shopify.dev/docs/api/admin-graphql/latest/objects/WebhookSubscription), [webhookSubscriptions query](https://shopify.dev/docs/api/admin-graphql/latest/queries/webhookSubscriptions), [About webhooks](https://shopify.dev/docs/apps/build/webhooks).

### What Shopify tells you to do instead

Shopify says plainly that webhook delivery is not always guaranteed and that an app should not rely on webhooks alone. Its advice is a "reconciliation job": a task that runs from time to time, fetches the current data from Shopify, and brings the app back in line. Many of its queries accept an `updated_at` filter, which lets the job ask only for what changed since its last run. Sources: [About webhooks](https://shopify.dev/docs/apps/build/webhooks), [Webhook best practices](https://shopify.dev/docs/apps/build/webhooks/best-practices).

After a long outage, Shopify's advice is the same: fetch the data from the outage period and pass it through the code that normally handles webhooks. Source: [Troubleshoot webhooks](https://shopify.dev/docs/apps/build/webhooks/troubleshooting-webhooks).

This gives back the current state of each order, not the events. If an order was created, paid and then edited while the receiver was down, re-reading it shows one order in its final state, not three events.

### A partial event log exists, but it is not the webhook

The Admin API has an `events` query that lists activity in the store, for example an order being placed or a product being created. Each entry has an action name, a time and the ID of the thing it is about. Shopify keeps this data for 1 year. It has no webhook body and the pages do not link it to webhook topics. Sources: [events query](https://shopify.dev/docs/api/admin-graphql/latest/queries/events), [REST Event resource](https://shopify.dev/docs/api/admin-rest/latest/resources/event).

The REST version of this resource is part of an API that Shopify has marked as legacy since 1 October 2024. Source: [REST Event resource](https://shopify.dev/docs/api/admin-rest/latest/resources/event).

### Retries and removal of the subscription

- Shopify retries a failed delivery 8 times over the next 4 hours. Any answer outside the 200 range counts as a failure, and so does taking more than 5 seconds. Source: [Verify webhook deliveries](https://shopify.dev/docs/apps/build/webhooks/verify-deliveries).
- After 8 failures in a row, Shopify deletes the subscription if it was created through the Admin API. No more webhooks arrive until someone creates it again. Source: [Verify webhook deliveries](https://shopify.dev/docs/apps/build/webhooks/verify-deliveries).
- For webhooks a merchant creates in the Shopify admin, under Settings > Notifications > Webhooks, the help page says the subscription is deleted automatically if the destination keeps failing. Source: [Shopify Help Center, Webhooks](https://help.shopify.com/en/manual/fulfillment/setup/notifications/webhooks).

### Dashboard log

The Dev Dashboard, where an app's developer manages the app, has a Logs page that shows single deliveries from the past 7 days, with filters for topic, status and shop. The data can lag by several minutes. For successful deliveries it shows only a sample, not every one. There is no documented way to read it by API. Sources: [Troubleshoot webhooks](https://shopify.dev/docs/apps/build/webhooks/troubleshooting-webhooks), [Troubleshoot Events](https://shopify.dev/docs/apps/build/events/troubleshoot).

The help page for webhooks created in the Shopify admin mentions no delivery log at all. Source: [Shopify Help Center, Webhooks](https://help.shopify.com/en/manual/fulfillment/setup/notifications/webhooks).

### Credentials for re-reading orders

- The `read_orders` permission covers orders created in the last 60 days. Adding `read_all_orders` reaches older ones. Source: [Access scopes](https://shopify.dev/docs/api/usage/access-scopes).
- An app that belongs to the same Shopify organization as the store does not need Shopify's approval for `read_all_orders`. An app built under a Partner organization does. Source: [Access scopes](https://shopify.dev/docs/api/usage/access-scopes).
- An app in the same organization as the store can get an access token from its client ID and client secret alone. The token lasts about 24 hours and is then requested again. Source: [Client credentials grant](https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens/client-credentials-grant).

### Rate limits

The GraphQL Admin API charges "cost points" for each query. A store on a standard plan gets 100 points per second with a bucket of 2,000, an Advanced plan gets 200 and 4,000, and Shopify Plus gets 1,000 and 20,000. One query can cost at most 1,000 points. Source: [GraphQL Admin API rate limits](https://shopify.dev/docs/apps/build/apis/graphql-admin/rate-limits).

Lists are capped at 25,000 objects, and inputs that take a list are capped at 250 items. Source: [API limits](https://shopify.dev/docs/api/usage/limits).

## What this means for a relay

Two ideas were being tested:

- **(a) Backfill**: connect a sender and find the events missed before the relay was installed.
- **(b) Cross-check**: compare the relay's own record with the sender's record, as a safety net for the times the relay itself was down.

### Stripe

- **(a) Backfill: possible, for the last 30 days.** The relay can list every event from the past 30 days with its full body. With `delivery_success=false` it can ask for only the ones Stripe could not deliver to Riya's old endpoint.
- **(b) Cross-check: possible, for the last 30 days.** The relay can list event IDs for a time window and compare them with the IDs it stored. Every Stripe event has a stable ID starting with `evt_`, so the comparison is exact.
- **What Riya hands over:** a restricted key with the `event_read` permission and nothing else.

Three cautions, which are our own reading of the pages and not statements from Stripe:

- An event read from the API does not come with the `Stripe-Signature` header that a real webhook carries. If Riya's apps check that signature, the relay cannot pass a fetched event to them as if it were the original delivery. Asking Stripe to re-send keeps the signature, but re-sending has no documented API endpoint.
- A fetched event is formatted for the API version at the time it was created. A webhook endpoint can be pinned to a different version, so the body may not match what the endpoint would have received.
- Stripe's wording for `delivery_success` is about all of the account's endpoints together. If Riya has other endpoints, an event can show as failed because one of those failed.

### GitHub

- **(a) Backfill: partly possible, for the last 3 days only.** Deliveries belong to a webhook. If Riya already had a webhook pointing at her own server, its failed deliveries from the past 3 days can be listed and their bodies fetched. Anything older is gone. The Events API reaches 30 days but returns different data, covers fewer event types and stops at 300 events.
- **(b) Cross-check: possible, within 3 days.** The relay can list a webhook's deliveries, compare each `guid` with the delivery IDs it stored, and ask GitHub to send the missing ones again. GitHub then sends a normal, signed delivery to the relay. Because GitHub never retries by itself, this check is the only way a GitHub event survives the relay being down, and it has to run well inside the 3 days.
- **What Riya hands over:** a fine-grained personal access token limited to the repositories involved, with the "Webhooks" permission set to read and write. Read alone is enough to find gaps but not to ask for a re-delivery. For an organization webhook the token must belong to an organization owner.

### Shopify

- **(a) Backfill: not possible as events.** Shopify keeps no list of past deliveries that an API can read. What is possible is a different thing: re-reading recent orders through the Admin API and treating each one as "this order exists and looks like this now".
- **(b) Cross-check: partly possible.** The relay cannot compare delivery by delivery. It can ask Shopify for the orders created or updated in a time window and check that it holds a webhook for each. This catches an order that was missed entirely. It does not catch a missed update to an order the relay already knows about, unless the relay also compares `updated_at` times.
- **What Riya hands over:** an app on her store with `read_orders` (and `read_all_orders` to go back more than 60 days), and its client ID and client secret. This is far more access than the other two senders need, because it reads the orders themselves and not a log of events.

One more risk comes from Shopify and not from the relay's design: if the relay fails 8 deliveries in a row, Shopify can delete the webhook subscription. After that no events arrive at all, even once the relay is healthy again, until the subscription is created again.

### Overall

| | Stripe | GitHub | Shopify |
| --- | --- | --- | --- |
| (a) Backfill before install | Possible, 30 days | Partly, 3 days | Not possible as events |
| (b) Cross-check against the sender | Possible, 30 days | Possible, 3 days | Partly, by re-reading orders |

## Unverified or unclear

- **Stripe re-send window.** "How events work" says an event can be re-sent from the Dashboard for up to 15 days. The command-line page says events from the last 30 days can be re-sent. These are two official pages that disagree, or the two tools have different limits. Not resolved.
- **Stripe re-send by API.** The API reference shows no endpoint for re-sending an event. The command-line tool must call something to do it, but that call is not documented, so whether a relay may use it is unverified.
- **Stripe permission for listing events.** The permissions reference names `event_read`. "How events work" instead describes a restricted key with read access to the resource of each event type (for example payment intents). "Manage webhook endpoints" adds that `webhook_write` also allows listing events. Which of these is the minimum was not tested with a real key.
- **Stripe signature on fetched events.** No page says that events read from the API lack a signature. This follows from the signature being a header on the webhook request, and is our inference.
- **Stripe `delivery_success` per endpoint.** The pages do not say whether the filter can be limited to one endpoint. The parameter list shows no such option.
- **GitHub 3-day limit on the API.** The 3 days are stated in the guides and the changelog. The REST reference pages for the delivery endpoints state no time limit. That the API returns nothing older than 3 days is very likely but was not confirmed by a call.
- **GitHub previous retention.** The 2023 changelog note does not say what the period was before. A search result described an older note from 2021 that mentioned 30 days, but that page was not read.
- **GitHub stored signature.** The single-delivery endpoint returns the request headers. Whether those include the signature header, and whether the returned body is byte-for-byte what was sent, is unverified. Asking for a re-delivery avoids the question.
- **GitHub deliveries after a webhook's URL is changed or the webhook is deleted.** Not covered on the pages read.
- **GitHub Events API compared with webhook bodies.** The pages read do not say how the two differ.
- **Shopify subscription removal.** "Verify webhook deliveries" limits automatic deletion to subscriptions created through the Admin API. "Troubleshoot webhooks" says only that the subscription is removed if failures persist. "Troubleshoot Events" says deliveries stop being attempted. What happens to a subscription declared in an app's configuration file is not stated on these pages.
- **Shopify delivery log for admin-created webhooks.** The help page mentions none. Absence on one page is not proof that none exists.
- **Shopify retry change note.** A Shopify changelog entry about the retry schedule appeared in search results but returned "not found" when opened, so it is not used here.
- **Shopify scope for the `events` query.** The page does not name the permission it needs.
- **Shopify "Events".** Shopify now has a second delivery system called Events next to classic webhooks. Its troubleshooting page describes the same 7-day log and no replay. The comparison page between the two was not read.
- **Nothing here was tested against a live account.** Every statement comes from documentation.
