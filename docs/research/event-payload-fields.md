# Where the customer and the order are inside Stripe, Shopify and GitHub events

Research for issue #7. Every page cited here was read on 2026-12-23. All example shapes in this file are written for this file with invented values. They are not copied from the vendors' docs.

## The short answer

The three senders do not agree on anything a relay needs. Stripe puts the event type and the event ID in the body. Shopify and GitHub put them in HTTP headers. Stripe and Shopify events can carry a customer, but in different places, with different ID formats, and the customer can be missing. GitHub events have no customer at all.

| Sender | Where the event type is | Event or delivery ID | Customer | Order or payment | Amount |
| --- | --- | --- | --- | --- | --- |
| Stripe (snapshot events) | Body: `type`, for example `payment_intent.succeeded` | Body: `id` (starts with `evt_`). The same ID is sent again on a retry. | Body: `data.object.customer` (an ID such as `cus_…`, can be `null`). Email and name sit in different fields for each object type, see below. | Body: `data.object.id` (for example `pi_…`, `ch_…`, `cs_…`, `in_…`, `re_…`). A shop's own order number is only present if the shop put it in `data.object.metadata` or `client_reference_id`. | Body: `data.object.amount` or `amount_total` or `amount_paid`, an integer in the smallest currency unit, with `data.object.currency` in lowercase |
| Shopify (classic webhooks, order topics) | Header: `X-Shopify-Topic`, for example `orders/paid`. It is not in the body. | Header: `X-Shopify-Webhook-Id` (one per delivery, kept on retries). Header: `X-Shopify-Event-Id` (shared by all deliveries from one merchant action). | Body: `customer.id`, `customer.email`, `customer.first_name`, `customer.last_name`, plus top-level `email`. `customer` can be `null`. | Body: `id` (numeric order ID), `name` (for example `#1042`), `order_number` | Body: `total_price`, a decimal string in whole currency units such as `"59.90"`, with `currency` in uppercase |
| GitHub | Header: `X-GitHub-Event`, for example `push`. Many events also have a body field `action`. | Header: `X-GitHub-Delivery` (the same value is sent again on a redelivery) | None. The nearest thing is the developer who triggered the event: `sender.login`, `pusher.name`, `deployment.creator.login`, `workflow_run.actor.login`. | None. The nearest things are the repository (`repository.full_name`) and the commit (`after`, `deployment.sha`, `workflow_run.head_sha`). | None |

Three consequences follow from the table.

1. A relay must store the request headers as well as the body. For Shopify and GitHub the body alone does not say what kind of event it is.
2. A relay can read the customer out of most Stripe and Shopify store events with a fixed list of field paths per event type. It cannot do this for every event, and the list of failure cases below is long enough that any "customers affected" number is a lower bound, not an exact count.
3. No field links a Stripe payment to a Shopify order in the official docs. The only value both senders can carry is the customer's email address, which is personal data and is optional on both sides.

## Stripe

### How a Stripe event is built

Stripe has two payload formats, and the shop picks one when it creates the webhook destination ([How events work](https://docs.stripe.com/events/how-events-work)).

- A **snapshot event** carries the full object the event is about, as it looked when the event was created. This is the classic format.
- A **thin event** carries only the event type, the event ID and the ID of the related object. The receiver has to call the Stripe API to get the rest. Stripe's docs now recommend thin events for new integrations.

The fields of a snapshot event ([Event object](https://docs.stripe.com/api/events/object)):

| What | Field path | Notes |
| --- | --- | --- |
| Event type | `type` | Named `resource.event`, for example `charge.refunded` ([Types of events](https://docs.stripe.com/api/events/types)) |
| Event ID | `id` | Stripe says to log event IDs to spot duplicate deliveries ([Webhooks](https://docs.stripe.com/webhooks#handle-duplicate-events)) |
| The object the event is about | `data.object` | Its type is in `data.object.object`, for example `payment_intent` |
| What changed | `data.previous_attributes` | Only on update events |
| API version of the payload | `api_version` | Decides the shape of `data.object` |
| Test or live | `livemode` | `false` for sandbox and test events |
| Time | `created` | Seconds since 1970. Stripe says not to use it for ordering. |

The only Stripe-specific header the webhook guide describes is `Stripe-Signature`, which holds a timestamp and a signature ([Webhooks](https://docs.stripe.com/webhooks#verify-manually)). The event type is not in a header.

Objects inside a webhook are always in their "minimal form". A field such as `customer` is a plain ID string, never the full customer object, and the receiver must call the API to get more ([Expanding responses](https://docs.stripe.com/expand#with-webhooks)). So a `payment_intent.succeeded` event never contains the customer's name or the customer record's email.

Amounts are integers in the smallest unit of the currency: `1099` means 10.99 USD, and `500` means 500 JPY because the yen has no smaller unit ([Currencies](https://docs.stripe.com/currencies#zero-decimal)). Currency codes are three lowercase letters.

### payment_intent.succeeded and payment_intent.payment_failed

`data.object` is a PaymentIntent, Stripe's record of one attempt to collect a payment ([PaymentIntent object](https://docs.stripe.com/api/payment_intents/object)).

| What | Field path | Notes |
| --- | --- | --- |
| Payment ID | `data.object.id` | Starts with `pi_` |
| Customer ID | `data.object.customer` | Nullable. Present only if the shop attached a Stripe Customer. |
| Customer email | `data.object.receipt_email` | Nullable. It is the address a receipt goes to, not a customer record. |
| Customer name | `data.object.shipping.name` | Only if shipping details were given. There is no other name field. |
| Order reference | `data.object.metadata` | Free-form key and value pairs set by the shop. Stripe's own example is `metadata[order_id]` ([Payment Intents](https://docs.stripe.com/payments/payment-intents)). |
| Amount and currency | `data.object.amount`, `data.object.amount_received`, `data.object.currency` | Integer, smallest unit |
| Status | `data.object.status` | One of `requires_payment_method`, `requires_confirmation`, `requires_action`, `processing`, `requires_capture`, `canceled`, `succeeded` |
| Why it failed | `data.object.last_payment_error.code`, `.message`, `.decline_code` | Null unless the last attempt failed |
| Related charge | `data.object.latest_charge` | An ID starting with `ch_` |

```json
{
  "id": "evt_1ExampleA1",
  "object": "event",
  "type": "payment_intent.succeeded",
  "api_version": "2026-11-18.example",
  "created": 1798000000,
  "livemode": false,
  "data": {
    "object": {
      "id": "pi_3ExampleB2",
      "object": "payment_intent",
      "amount": 5990,
      "amount_received": 5990,
      "currency": "inr",
      "customer": "cus_ExampleC3",
      "receipt_email": "asha.verma@example.com",
      "latest_charge": "ch_3ExampleD4",
      "metadata": { "order_id": "1042" },
      "status": "succeeded"
    }
  }
}
```

### charge.succeeded, charge.failed and charge.refunded

`data.object` is a Charge ([Charge object](https://docs.stripe.com/api/charges/object)). This is the Stripe payment object with the most customer detail in it.

| What | Field path | Notes |
| --- | --- | --- |
| Charge ID | `data.object.id` | Starts with `ch_` |
| Customer ID | `data.object.customer` | Nullable |
| Customer email, name, phone | `data.object.billing_details.email`, `.name`, `.phone` | Each nullable. Also `data.object.receipt_email`. |
| Customer address | `data.object.billing_details.address`, `data.object.shipping` | Nullable |
| Payment it belongs to | `data.object.payment_intent` | Nullable ID |
| Amount and currency | `data.object.amount`, `data.object.amount_captured`, `data.object.amount_refunded`, `data.object.currency` | |
| Status | `data.object.status` (`succeeded`, `pending` or `failed`), `data.object.paid`, `data.object.refunded` | `refunded` is true only for a full refund |
| Why it failed | `data.object.failure_code`, `data.object.failure_message` | |
| Card details | `data.object.payment_method_details.card.last4`, `.brand`, `.fingerprint` and more | |

```json
{
  "id": "evt_1ExampleE5",
  "type": "charge.succeeded",
  "data": {
    "object": {
      "id": "ch_3ExampleD4",
      "object": "charge",
      "amount": 5990,
      "currency": "inr",
      "customer": "cus_ExampleC3",
      "billing_details": {
        "email": "asha.verma@example.com",
        "name": "Asha Verma",
        "phone": null
      },
      "payment_intent": "pi_3ExampleB2",
      "paid": true,
      "refunded": false,
      "status": "succeeded"
    }
  }
}
```

### checkout.session.completed

`data.object` is a Checkout Session, the record of one visit to Stripe's hosted payment page ([Checkout Session object](https://docs.stripe.com/api/checkout/sessions/object)).

| What | Field path | Notes |
| --- | --- | --- |
| Session ID | `data.object.id` | Starts with `cs_` |
| Customer ID | `data.object.customer` | Nullable |
| Customer email, name, phone | `data.object.customer_details.email`, `.name`, `.phone` | The object is nullable, and so is each field. `data.object.customer_email` is only the value the shop used to prefill the form. |
| Order reference | `data.object.client_reference_id`, `data.object.metadata` | Both set by the shop. Stripe says `client_reference_id` can hold a customer ID, a cart ID or something similar from the shop's own system. |
| Payment it belongs to | `data.object.payment_intent` | Nullable ID |
| Amount and currency | `data.object.amount_total`, `data.object.currency` | Both nullable |
| Status | `data.object.status` (`open`, `complete`, `expired`), `data.object.payment_status` (`paid`, `unpaid`, `no_payment_required`) | |

```json
{
  "id": "evt_1ExampleF6",
  "type": "checkout.session.completed",
  "data": {
    "object": {
      "id": "cs_test_ExampleG7",
      "object": "checkout.session",
      "amount_total": 5990,
      "currency": "inr",
      "customer": "cus_ExampleC3",
      "customer_details": {
        "email": "asha.verma@example.com",
        "name": "Asha Verma"
      },
      "client_reference_id": "cart_8841",
      "payment_intent": "pi_3ExampleB2",
      "payment_status": "paid",
      "status": "complete"
    }
  }
}
```

### invoice.paid and invoice.payment_failed

`data.object` is an Invoice ([Invoice object](https://docs.stripe.com/api/invoices/object)). Invoices matter mostly for subscriptions.

| What | Field path | Notes |
| --- | --- | --- |
| Invoice ID and number | `data.object.id` (starts with `in_`), `data.object.number` | `number` is the human-readable one printed on the invoice |
| Customer ID | `data.object.customer` | Not marked nullable in the reference |
| Customer email, name, phone | `data.object.customer_email`, `data.object.customer_name`, `data.object.customer_phone` | Each nullable. Copied from the customer when the invoice is finalized. |
| Amount and currency | `data.object.amount_due`, `data.object.amount_paid`, `data.object.total`, `data.object.currency` | |
| Status | `data.object.status` | `draft`, `open`, `paid`, `uncollectible` or `void` |

```json
{
  "id": "evt_1ExampleH8",
  "type": "invoice.payment_failed",
  "data": {
    "object": {
      "id": "in_1ExampleJ9",
      "object": "invoice",
      "number": "EXMPL-0007",
      "customer": "cus_ExampleK1",
      "customer_email": "noor.rahman@example.com",
      "customer_name": "Noor Rahman",
      "amount_due": 149900,
      "amount_paid": 0,
      "currency": "inr",
      "status": "open"
    }
  }
}
```

### refund.created

`data.object` is a Refund ([Refund object](https://docs.stripe.com/api/refunds/object)). A refund also causes a `charge.refunded` event whose `data.object` is the Charge ([Types of events](https://docs.stripe.com/api/events/types)).

| What | Field path | Notes |
| --- | --- | --- |
| Refund ID | `data.object.id` | Starts with `re_` |
| Customer ID | `data.object.customer` | Nullable. No email or name on this object. |
| What was refunded | `data.object.charge`, `data.object.payment_intent` | Nullable IDs |
| Amount and currency | `data.object.amount`, `data.object.currency` | |
| Status and reason | `data.object.status` (`pending`, `requires_action`, `succeeded`, `failed`, `canceled`), `data.object.reason` | |

```json
{
  "id": "evt_1ExampleL2",
  "type": "refund.created",
  "data": {
    "object": {
      "id": "re_3ExampleM3",
      "object": "refund",
      "amount": 5990,
      "currency": "inr",
      "charge": "ch_3ExampleD4",
      "payment_intent": "pi_3ExampleB2",
      "customer": "cus_ExampleC3",
      "reason": "requested_by_customer",
      "status": "succeeded"
    }
  }
}
```

### customer.created and customer.updated

`data.object` is the Customer itself ([Customer object](https://docs.stripe.com/api/customers/object)): `data.object.id` (starts with `cus_`), `data.object.email`, `data.object.name`, `data.object.phone`, `data.object.address`, `data.object.shipping`. All except `id` are nullable. These are the only events that tie a `cus_…` ID to an email and a name.

### Which Stripe fields hold personal data

- Email addresses: `receipt_email`, `billing_details.email`, `customer_details.email`, `customer_email`, and `email` on a Customer.
- Names and phone numbers: `billing_details.name` and `.phone`, `customer_details.name` and `.phone`, `shipping.name` and `.phone`, `customer_name`, `customer_phone`, and `name` and `phone` on a Customer.
- Postal addresses: `billing_details.address`, `shipping.address`, `customer_details.address`, `customer_address`, `customer_shipping`.
- Card details: `payment_method_details.card` on a Charge holds the last four digits, brand, expiry and a fingerprint of the card. The full card number is not there.
- Free text: `metadata` and `description` can hold anything the shop wrote. Stripe tells shops never to put sensitive information in metadata ([Metadata](https://docs.stripe.com/metadata)), but a relay cannot know whether they followed that.
- The customer ID (`cus_…`) is not a name or an email, but it identifies one person inside the shop's Stripe account.

### What changes the shape of a Stripe event

- **Thin events.** A thin event has `id`, `type` (written with a `v1.` prefix, for example `v1.payment_intent.succeeded`), `created` (a text timestamp, not a number), `livemode`, and `related_object.id`, `related_object.type` and `related_object.url`. It has no `data.object`, so it has no customer, no amount and no status ([How events work](https://docs.stripe.com/events/how-events-work#thin-events), [thin event types](https://docs.stripe.com/api/v2/core/events/event-types)). The thin catalogue includes `v1.payment_intent.succeeded`, `v1.payment_intent.payment_failed`, `v1.invoice.paid`, `v1.invoice.payment_failed` and `v1.refund.created`.

  ```json
  {
    "id": "evt_test_ExampleN4",
    "object": "v2.core.event",
    "type": "v1.payment_intent.succeeded",
    "created": "2026-12-23T09:15:00.000Z",
    "livemode": false,
    "related_object": {
      "id": "pi_3ExampleB2",
      "type": "payment_intent",
      "url": "/v1/payment_intents/pi_3ExampleB2"
    }
  }
  ```

- **API versions.** The shape of `data.object` follows the API version set on the webhook destination, or the account's default version, and the version used is written in `api_version` ([Webhooks, API versioning](https://docs.stripe.com/webhooks#api-versioning)). Stripe says every version before `2024-09-30.acacia` has breaking changes, and that a new breaking release comes out twice a year ([How events work](https://docs.stripe.com/events/how-events-work#snapshot-events)). A real example: version `2025-03-31.basil` removed `payment_intent` and `charge` from the Invoice and removed `invoice` from the PaymentIntent and the Charge ([Basil changelog](https://docs.stripe.com/changelog/basil/2025-03-31/add-support-for-multiple-partial-payments-on-invoices)). A shop on an older version still sends those fields. The field paths in this file come from the current reference pages.
- **Guest payments.** `customer` is `null` whenever the shop did not attach a Stripe Customer to the payment.
- **One action, several events.** Stripe says one action can produce several events, and gives the example of a new subscription producing both `customer.subscription.created` and `payment_intent.succeeded` ([How events work](https://docs.stripe.com/events/how-events-work)). The events about one payment can have different `data.object` types: a PaymentIntent in one, a Charge in another, a Checkout Session in a third.

## Shopify

### How a Shopify webhook is built

A classic Shopify webhook is an HTTP POST whose body is the resource itself, with nothing wrapped around it. The body of `orders/paid` is the order. Everything about the delivery is in the headers ([Webhooks delivery structure](https://shopify.dev/docs/apps/build/webhooks/delivery-structure), [Webhooks reference](https://shopify.dev/docs/api/webhooks)).

| What | Where | Notes |
| --- | --- | --- |
| Event type | Header `X-Shopify-Topic` | Named `resource/action`, for example `orders/create` |
| Delivery ID | Header `X-Shopify-Webhook-Id` | Unique per delivery. A retry keeps the same value ([Verify deliveries](https://shopify.dev/docs/apps/build/webhooks/verify-deliveries#ignoring-duplicates)). |
| Event ID | Header `X-Shopify-Event-Id` | Shared by every delivery that came from the same merchant action |
| Which shop | Header `X-Shopify-Shop-Domain` | The shop's `myshopify.com` domain |
| API version of the payload | Header `X-Shopify-API-Version` | For example `2026-10` |
| Time | Header `X-Shopify-Triggered-At` | Shopify suggests this or the body's `updated_at` for ordering |
| Signature | Header `X-Shopify-Hmac-Sha256` | |

Shopify says header names should be matched without regard to upper or lower case.

Money is a decimal string in whole currency units, for example `"59.90"`, and currency codes are three uppercase letters. This is the opposite of Stripe on both counts.

### orders/create, orders/paid, orders/updated, orders/cancelled and orders/fulfilled

The sample payloads for these five topics in the Webhooks reference have exactly the same set of top-level fields. The body is the order ([Webhooks reference](https://shopify.dev/docs/api/webhooks), [Order resource](https://shopify.dev/docs/api/admin-rest/latest/resources/order)).

| What | Field path | Notes |
| --- | --- | --- |
| Order ID | `id` | A large number. Shopify says this ID is for API use and is different from the order number the shop owner and customer see. |
| Order number shown to people | `name` (for example `#1042`), `order_number` (for example `1042`) | Shopify says `name` is not unique across shops ([Order object](https://shopify.dev/docs/api/admin-graphql/latest/objects/Order)). There is also `confirmation_number`, a random code Shopify says is not guaranteed to be unique. |
| Customer ID | `customer.id` | A number. `customer` can be `null`. |
| Customer email | `email`, `contact_email`, `customer.email` | |
| Customer name | `customer.first_name`, `customer.last_name` | Also `billing_address.name` and `shipping_address.name` |
| Customer phone | `phone`, `customer.phone` | |
| Amount | `total_price`, `current_total_price` | Decimal strings in the shop's currency. `current_total_price` is the total after returns. |
| Currency | `currency`, `presentment_currency` | `presentment_currency` is the currency the customer saw. `total_price_set.presentment_money.amount` is the amount in that currency. |
| Payment status | `financial_status` | `pending`, `authorized`, `partially_paid`, `paid`, `partially_refunded`, `refunded` or `voided` |
| Delivery status | `fulfillment_status` | |
| Cancelled | `cancelled_at`, `cancel_reason` | `cancelled_at` is `null` unless the order is cancelled |
| Test order | `test` | `true` or `false` |
| Payment provider names | `payment_gateway_names` | A list of names |
| Time | `created_at`, `updated_at` | |

Shopify states that an order may have no customer, that apps should not depend on the `customer` object existing, and that it can be `null` for orders made through Shopify's point of sale ([Order resource](https://shopify.dev/docs/api/admin-rest/latest/resources/order)).

```http
X-Shopify-Topic: orders/paid
X-Shopify-Shop-Domain: example-store.myshopify.com
X-Shopify-API-Version: 2026-10
X-Shopify-Webhook-Id: 11111111-2222-4333-8444-555555555555
X-Shopify-Event-Id: 66666666-7777-4888-9999-000000000000
X-Shopify-Triggered-At: 2026-12-23T09:15:00.000000Z
```

```json
{
  "id": 7000000000001,
  "name": "#1042",
  "order_number": 1042,
  "email": "asha.verma@example.com",
  "created_at": "2026-12-23T14:45:00+05:30",
  "updated_at": "2026-12-23T14:45:07+05:30",
  "currency": "INR",
  "total_price": "59.90",
  "financial_status": "paid",
  "fulfillment_status": null,
  "cancelled_at": null,
  "test": true,
  "payment_gateway_names": ["example_gateway"],
  "customer": {
    "id": 8000000000002,
    "email": "asha.verma@example.com",
    "first_name": "Asha",
    "last_name": "Verma",
    "phone": null
  }
}
```

### refunds/create

The body is the refund, not the order. It has no customer and no top-level amount ([Webhooks reference](https://shopify.dev/docs/api/webhooks)).

| What | Field path | Notes |
| --- | --- | --- |
| Refund ID | `id` | |
| Order it belongs to | `order_id` | The only link back to the order and so to the customer |
| Amount | `transactions[].amount` | One entry per money movement. `transactions[].currency` is `null` in Shopify's sample. |
| Result | `transactions[].kind`, `transactions[].status` | |
| Items returned | `refund_line_items[]` | |

```json
{
  "id": 9000000000003,
  "order_id": 7000000000001,
  "created_at": "2026-12-23T16:02:00+05:30",
  "note": "Wrong size",
  "transactions": [
    {
      "id": 9100000000004,
      "order_id": 7000000000001,
      "kind": "refund",
      "status": "success",
      "amount": "59.90",
      "gateway": "example_gateway"
    }
  ]
}
```

### Topics with a different shape

- `orders/delete` carries only `id`.
- `orders/edited` wraps everything in `order_edit`, with the order's ID at `order_edit.order_id`. It has no customer and no total.
- `customers/create` and `customers/update` carry the customer at the top level: `id`, `email`, `first_name`, `last_name`, `phone`, `addresses`.
- `customers/redact` and `shop/redact` are privacy requests that Shopify requires App Store apps to subscribe to. `customers/redact` carries `shop_domain`, `customer.id`, `customer.email`, `customer.phone` and `orders_to_redact`.

All four are in the [Webhooks reference](https://shopify.dev/docs/api/webhooks).

### Which Shopify fields hold personal data

Shopify itself classes everything about a single customer or order as "protected customer data", and names four kinds of field as directly identifying a person: name, address, phone and email ([Protected customer data](https://shopify.dev/docs/apps/launch/protected-customer-data)). In an order payload those are:

- `email`, `contact_email`, `phone`
- everything under `customer`, including `customer.default_address`
- everything under `billing_address` and `shipping_address`
- `browser_ip` and `client_details` (the customer's IP address and browser details)
- `note` and `note_attributes`, which are free text

### What changes the shape of a Shopify webhook

- **API versions.** Shopify releases a version every three months and supports each for at least 12 months. If the version a subscription asked for has been retired, Shopify "falls forward" and sends the payload in the oldest version it still supports. The header `X-Shopify-API-Version` says which version was used ([API versioning](https://shopify.dev/docs/api/usage/versioning)).
- **Trimmed payloads.** A subscription can set `include_fields`, and then the body holds only those fields. A subscription can also set a `filter`, so some changes are never delivered ([Webhooks delivery structure](https://shopify.dev/docs/apps/build/webhooks/delivery-structure)).
- **Redacted customer fields.** Shopify says webhooks include only the customer fields an app has been approved for, and that the rest are redacted. An app that has not been approved for name, address, phone or email gets payloads without them ([Protected customer data](https://shopify.dev/docs/apps/launch/protected-customer-data)).
- **Events, a second delivery system.** Shopify now offers "Events" next to classic webhooks. An Events delivery uses headers without the `X-` prefix (`Shopify-Topic: Product`, `Shopify-Action: update`, `Shopify-Webhook-Id`), and its body is whatever GraphQL query the subscriber wrote, so it has no fixed shape. Shopify says Events cover only some of its resources ([Events and webhooks](https://shopify.dev/docs/apps/build/events-webhooks), [Verify deliveries](https://shopify.dev/docs/apps/build/webhooks/verify-deliveries)).
- **One order, several webhooks.** `orders/create`, `orders/paid` and `orders/updated` each carry the whole order with the same order `id`, so one order can reach a relay more than once under different topics. Shopify does not guarantee the order of arrival within a topic or across topics for the same resource ([About webhooks](https://shopify.dev/docs/apps/build/webhooks)).

## GitHub

### How a GitHub webhook is built

The event name is in a header. The body's fields depend on the event ([Webhook events and payloads](https://docs.github.com/en/webhooks/webhook-events-and-payloads)).

| What | Where | Notes |
| --- | --- | --- |
| Event type | Header `X-GitHub-Event` | For example `push`, `deployment_status`, `workflow_run` |
| Kind of change | Body `action` | For example `completed`, `created`, `published`. `push` has no `action`. |
| Delivery ID | Header `X-GitHub-Delivery` | A unique ID. A redelivery reuses the same value ([Best practices](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks)). |
| Which webhook | Header `X-GitHub-Hook-ID` | |
| Where the webhook was set up | Headers `X-GitHub-Hook-Installation-Target-Type` and `X-GitHub-Hook-Installation-Target-ID` | For example `repository` |
| Repository | Body `repository.id`, `repository.full_name`, `repository.owner.login` | |
| Who triggered it | Body `sender.login`, `sender.id` | |
| Signature | Header `X-Hub-Signature-256` | Only if the webhook has a secret |

There is no customer, no order and no amount in any of these events. The nearest thing to a customer is the developer who caused the event. GitHub warns that `sender` is sometimes a placeholder account called `ghost` when it cannot name a real user, so `sender` does not always identify a person.

### push

| What | Field path | Notes |
| --- | --- | --- |
| Branch or tag | `ref` | For example `refs/heads/main` |
| Commit before and after | `before`, `after` | Commit hashes |
| Newest commit | `head_commit.id`, `head_commit.message`, `head_commit.timestamp` | `head_commit` can be `null` |
| All pushed commits | `commits[].id`, `commits[].message`, `commits[].author.name`, `commits[].author.email` | At most 2048 commits |
| Who pushed | `pusher.name`, `pusher.email`, `sender.login` | `pusher.email` can be `null` |
| Flags | `created`, `deleted`, `forced` | |

```json
{
  "ref": "refs/heads/main",
  "before": "1111111111111111111111111111111111111111",
  "after": "2222222222222222222222222222222222222222",
  "forced": false,
  "head_commit": {
    "id": "2222222222222222222222222222222222222222",
    "message": "Fix rounding in order totals",
    "timestamp": "2026-12-23T14:40:00+05:30",
    "author": { "name": "Dev Example", "email": "dev@example.com" }
  },
  "pusher": { "name": "dev-example", "email": "dev@example.com" },
  "repository": { "id": 100001, "full_name": "example-store/shop-backend" },
  "sender": { "login": "dev-example", "id": 200002 }
}
```

### deployment and deployment_status

| What | Field path | Notes |
| --- | --- | --- |
| Deployment ID | `deployment.id` | |
| Commit and branch | `deployment.sha`, `deployment.ref` | |
| Where it was deployed | `deployment.environment` | For example `production` |
| Who created it | `deployment.creator.login` | `creator` can be `null` |
| Result (`deployment_status` only) | `deployment_status.state` | GitHub lists `pending`, `success`, `failure` and `error`. No event is sent for the `inactive` state. |
| Status ID (`deployment_status` only) | `deployment_status.id` | |
| Workflow that did it | `workflow_run.id`, `workflow_run.html_url` | `workflow_run` can be `null` |

```json
{
  "action": "created",
  "deployment_status": { "id": 300003, "state": "failure", "environment": "production" },
  "deployment": {
    "id": 400004,
    "sha": "2222222222222222222222222222222222222222",
    "ref": "main",
    "environment": "production",
    "creator": { "login": "dev-example", "id": 200002 }
  },
  "repository": { "id": 100001, "full_name": "example-store/shop-backend" },
  "sender": { "login": "dev-example", "id": 200002 }
}
```

### workflow_run

A workflow run is one run of a GitHub Actions workflow, GitHub's built-in way to test and deploy code.

| What | Field path | Notes |
| --- | --- | --- |
| Kind of change | `action` | `requested`, `in_progress` or `completed` |
| Run ID | `workflow_run.id`, `workflow_run.run_number`, `workflow_run.run_attempt` | |
| Workflow name | `workflow_run.name`, `workflow.name` | |
| Commit and branch | `workflow_run.head_sha`, `workflow_run.head_branch` | |
| Result | `workflow_run.status`, `workflow_run.conclusion` | `conclusion` can be `null` |
| Who started it | `workflow_run.actor.login`, `workflow_run.triggering_actor.login` | Both objects can be `null` |
| Commit author | `workflow_run.head_commit.author.name`, `.email` | |

```json
{
  "action": "completed",
  "workflow_run": {
    "id": 500005,
    "name": "Deploy",
    "run_number": 87,
    "head_branch": "main",
    "head_sha": "2222222222222222222222222222222222222222",
    "status": "completed",
    "conclusion": "success",
    "actor": { "login": "dev-example", "id": 200002 }
  },
  "repository": { "id": 100001, "full_name": "example-store/shop-backend" },
  "sender": { "login": "dev-example", "id": 200002 }
}
```

### release

| What | Field path | Notes |
| --- | --- | --- |
| Kind of change | `action` | `created`, `deleted`, `edited`, `prereleased`, `published`, `released` or `unpublished` |
| Release ID and tag | `release.id`, `release.tag_name`, `release.name` | |
| Where the tag points | `release.target_commitish` | A branch name or commit hash |
| Flags | `release.draft`, `release.prerelease` | |
| Who made it | `release.author.login` | `author` can be `null` |

```json
{
  "action": "published",
  "release": {
    "id": 600006,
    "tag_name": "v2.4.0",
    "name": "Checkout fixes",
    "target_commitish": "main",
    "draft": false,
    "prerelease": false,
    "author": { "login": "dev-example", "id": 200002 }
  },
  "repository": { "id": 100001, "full_name": "example-store/shop-backend" },
  "sender": { "login": "dev-example", "id": 200002 }
}
```

### Which GitHub fields hold personal data

These are about developers, not shoppers: `pusher.name`, `pusher.email`, the `author` and `committer` name and email on every commit, and the `login` and `id` of `sender`, `deployment.creator`, `workflow_run.actor` and `release.author`. Commit messages are free text.

### What changes the shape of a GitHub webhook

- **Content type.** The webhook's owner chooses between `application/json`, where the body is the JSON, and `application/x-www-form-urlencoded`, where the JSON is sent as a form field named `payload` ([Creating webhooks](https://docs.github.com/en/webhooks/using-webhooks/creating-webhooks)).
- **Who owns the webhook.** A GitHub App's webhook adds an `installation` object. An organization's webhook, or any event from a repository an organization owns, adds an `organization` object. An enterprise adds `enterprise`. A plain repository webhook has none of these ([Webhook events and payloads](https://docs.github.com/en/webhooks/webhook-events-and-payloads), [Types of webhooks](https://docs.github.com/en/webhooks/types-of-webhooks)).
- **Size limits.** Payloads over 25 MB are not delivered at all. A `push` lists at most 2048 commits.
- **The first event.** A new webhook first receives a `ping` event with `zen`, `hook_id` and `hook`. It is not about any code change.

## What this means for a relay

### How alike the three senders are

| Question | Stripe | Shopify | GitHub |
| --- | --- | --- | --- |
| Is the event type in the body? | Yes, `type` | No, header only | No, header only, plus `action` in the body for most events |
| Is a delivery ID in the body? | Yes, `id` | No, header only | No, header only |
| Is the body wrapped in an envelope? | Yes, the object is under `data.object` | No, the body is the object | No, the body has one named object per event |
| Does a retry keep the same ID? | Yes, the same event `id` | Yes, the same `X-Shopify-Webhook-Id` | Yes for a redelivery, the same `X-GitHub-Delivery` |
| How are amounts written? | Integer, smallest unit, lowercase currency | Decimal string, whole units, uppercase currency | No amounts |
| What is a customer ID? | Text starting with `cus_` | A number | No customers |
| Is the payload shape versioned? | Yes, `api_version` in the body | Yes, `X-Shopify-API-Version` header | Not stated in the pages read |

The senders share one thing: each gives a stable ID per event that survives retries, so a relay can recognise a repeat from any of them. The ID is in a different place for each.

### What a relay could pull out with a fixed list of paths

A fixed list of paths per event type gets these values, when they are present:

| Sender and event | Customer key | Customer email | Order or payment reference | Amount |
| --- | --- | --- | --- | --- |
| Stripe `payment_intent.*` | `data.object.customer` | `data.object.receipt_email` | `data.object.id` | `data.object.amount` and `.currency` |
| Stripe `charge.*` | `data.object.customer` | `data.object.billing_details.email` | `data.object.payment_intent`, `data.object.id` | `data.object.amount` and `.currency` |
| Stripe `checkout.session.*` | `data.object.customer` | `data.object.customer_details.email` | `data.object.payment_intent`, `data.object.id` | `data.object.amount_total` and `.currency` |
| Stripe `invoice.*` | `data.object.customer` | `data.object.customer_email` | `data.object.id`, `data.object.number` | `data.object.amount_due` and `.currency` |
| Stripe `refund.*` | `data.object.customer` | none | `data.object.payment_intent`, `data.object.charge` | `data.object.amount` and `.currency` |
| Shopify `orders/create`, `paid`, `updated`, `cancelled`, `fulfilled` | `customer.id` | `email` | `id`, `name` | `total_price` and `currency` |
| Shopify `refunds/create` | none | none | `order_id` | `transactions[].amount` |
| GitHub, any event | none | none | `repository.full_name` and a commit hash | none |

### Where that fails

1. **The customer is missing.** Stripe's `customer` is `null` for a guest payment. Shopify's `customer` can be `null`. Then the only handle on the person is an email address, and every email field is optional too.
2. **Stripe thin events have no data.** A shop that chose the thin format sends events with no customer, amount or status in them. Getting those needs a call to the Stripe API with the shop's secret key.
3. **Old Stripe API versions have different fields.** The paths above match the current reference. A shop pinned to an older version can send a different shape, and the only signal is `api_version`.
4. **Shopify payloads can be trimmed or redacted.** `include_fields` removes fields the shop did not ask for, and Shopify strips name, address, phone and email for apps not approved to see them.
5. **Some events only point at another event.** Shopify `refunds/create` has only `order_id`. Shopify `orders/delete` has only `id`. Stripe `refund.created` has no email. Finding the customer means looking up an earlier event for the same order or payment, which the relay may never have received.
6. **One purchase is many events.** A single paid order can arrive as several Stripe events and several Shopify webhooks. Counting events overstates the damage. Counting needs to be per distinct customer or per distinct order.
7. **The same person has two unrelated IDs.** Stripe's `cus_…` and Shopify's numeric `customer.id` have nothing in common. Counting customers across both senders without counting the same person twice needs the email address, which is personal data.
8. **GitHub has nothing to count.** A failed GitHub delivery affects a deployment or a build, not a shopper.
9. **Custom fields are unknowable.** A shop's own order number inside Stripe lives in `metadata` under a key the shop chose. A fixed list cannot know that key.

### Facts that matter for built-in sample events

- Stripe marks non-live events with `livemode: false`, and Shopify marks test orders with `test: true`.
- Stripe IDs have a prefix for each object type: `evt_`, `pi_`, `ch_`, `cs_`, `in_`, `re_`, `cus_`. Shopify IDs are large numbers. GitHub commit IDs are 40-character hashes.
- A realistic Shopify or GitHub sample needs its headers, because the event type and the delivery ID are only there.
- The fields that would need invented values are the personal-data fields listed under each sender above.

## Unverified or unclear

- **Linking a Stripe payment to a Shopify order: unverified.** No official page read for this file says that a Stripe payment made through a Shopify checkout carries a Shopify order ID, order name or any other Shopify reference. What the official pages do say: Stripe lets a shop attach its own order ID as metadata ([Payment Intents](https://docs.stripe.com/payments/payment-intents)); and where Shopify Payments is supported, Shopify says Stripe cannot be turned on as a separate payment provider, because Stripe is the banking partner behind Shopify Payments and those payments are reported and managed in the Shopify admin ([Shopify Help Center](https://help.shopify.com/en/manual/payments/third-party-providers/payment-gateway-availability)). Whether a shop using Shopify Payments receives any Stripe webhooks at all is not stated on the pages read.
- **Stripe's support page on the "Stripe Card Payments" provider for Shopify: not read.** The page at support.stripe.com needs JavaScript and its text could not be read, so what that provider writes into Stripe payments is unverified.
- **Shopify's field-by-field descriptions for `name`, `order_number`, `total_price` and `test` on the REST Order page: not read.** That page shows only its first properties without clicking "show more". The field paths and value formats above come from the sample payloads in the Webhooks reference, and the meaning of `name` comes from the GraphQL Order page. The claim that `current_total_price` is the total after returns comes from the GraphQL field `currentTotalPriceSet`, which the REST field is assumed to match.
- **Which fields Shopify removes when customer data is redacted in a webhook: unclear.** The page says unapproved fields are redacted and shows GraphQL examples returning `null`. It does not show a redacted webhook body.
- **Whether GitHub webhook payloads are versioned: unverified.** The REST API versions page does not mention webhooks, and the webhook pages do not mention versions.
- **`repository` and `sender` sub-fields on GitHub.** The reference lists them as objects without listing their fields for each event. `repository.id`, `repository.full_name`, `repository.owner.login`, `sender.login` and `sender.id` come from the example delivery on the same page.
- **Whether a Stripe retry always reuses the event `id`.** Stripe says to detect duplicates by logging event IDs, which implies it. Stripe also says that in some cases two separate Event objects are created for the same thing, and those have different IDs. For those it says to compare `data.object.id` together with `type`.
- **Which Shopify topics fire for one purchase: unverified.** The pages read do not say which of `orders/create`, `orders/paid` and `orders/updated` are sent when one order is placed and paid. The same goes for which Stripe events one payment produces.
- **Shopify Events for orders.** The pages read do not list which resources Events covers, so whether a shop can receive order changes through Events instead of classic webhooks is unverified.

## Sources

All read on 2026-12-23.

Stripe

- Event object: https://docs.stripe.com/api/events/object
- Types of events (snapshot): https://docs.stripe.com/api/events/types
- Types of events (thin): https://docs.stripe.com/api/v2/core/events/event-types
- How events work: https://docs.stripe.com/events/how-events-work
- Receive Stripe events in your webhook endpoint: https://docs.stripe.com/webhooks
- Expanding responses: https://docs.stripe.com/expand
- PaymentIntent object: https://docs.stripe.com/api/payment_intents/object
- Charge object: https://docs.stripe.com/api/charges/object
- Checkout Session object: https://docs.stripe.com/api/checkout/sessions/object
- Invoice object: https://docs.stripe.com/api/invoices/object
- Refund object: https://docs.stripe.com/api/refunds/object
- Customer object: https://docs.stripe.com/api/customers/object
- Supported currencies: https://docs.stripe.com/currencies
- Metadata: https://docs.stripe.com/metadata
- The Payment Intents API: https://docs.stripe.com/payments/payment-intents
- Basil changelog, partial payments on invoices: https://docs.stripe.com/changelog/basil/2025-03-31/add-support-for-multiple-partial-payments-on-invoices

Shopify

- About webhooks: https://shopify.dev/docs/apps/build/webhooks
- Webhooks delivery structure: https://shopify.dev/docs/apps/build/webhooks/delivery-structure
- Verify webhook deliveries: https://shopify.dev/docs/apps/build/webhooks/verify-deliveries
- Webhooks reference (topics and sample payloads): https://shopify.dev/docs/api/webhooks
- Events and webhooks: https://shopify.dev/docs/apps/build/events-webhooks
- Order resource (REST): https://shopify.dev/docs/api/admin-rest/latest/resources/order
- Order object (GraphQL): https://shopify.dev/docs/api/admin-graphql/latest/objects/Order
- Protected customer data: https://shopify.dev/docs/apps/launch/protected-customer-data
- API versioning: https://shopify.dev/docs/api/usage/versioning
- Payment gateway availability (Help Center): https://help.shopify.com/en/manual/payments/third-party-providers/payment-gateway-availability

GitHub

- Webhook events and payloads: https://docs.github.com/en/webhooks/webhook-events-and-payloads
- Best practices for using webhooks: https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks
- Creating webhooks: https://docs.github.com/en/webhooks/using-webhooks/creating-webhooks
- Types of webhooks: https://docs.github.com/en/webhooks/types-of-webhooks
- About REST API versions: https://docs.github.com/en/rest/about-the-rest-api/api-versions
