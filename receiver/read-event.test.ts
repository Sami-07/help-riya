import { expect, test } from "vitest";
import { readEvent } from "./read-event.ts";

const nothing = { type: null, senderEventId: null, customerEmail: null };

function read(
  kind: Parameters<typeof readEvent>[0],
  body: string | Uint8Array,
  headers: Record<string, string> = {},
) {
  return readEvent(
    kind,
    new Headers(headers),
    typeof body === "string" ? new TextEncoder().encode(body) : body,
  );
}

const stripe = (object: unknown) =>
  read("stripe", JSON.stringify({ data: { object } })).customerEmail;
const shopify = (body: unknown) =>
  read("shopify", JSON.stringify(body)).customerEmail;

test("Stripe: the type and the ID are in the body", () => {
  expect(
    read("stripe", '{"id":"evt_8f2k","type":"payment_intent.succeeded"}'),
  ).toMatchObject({
    type: "payment_intent.succeeded",
    senderEventId: "evt_8f2k",
    customerEmail: null,
  });
});

test.each([
  [{ receipt_email: "a@shop.in" }, "a@shop.in"],
  [{ billing_details: { email: "b@shop.in" } }, "b@shop.in"],
  [{ customer_details: { email: "c@shop.in" } }, "c@shop.in"],
  [{ customer_email: "d@shop.in" }, "d@shop.in"],
  [
    {
      customer_email: "d@shop.in",
      customer_details: { email: "c@shop.in" },
      billing_details: { email: "b@shop.in" },
      receipt_email: "a@shop.in",
    },
    "a@shop.in",
  ],
  [
    {
      customer_email: "d@shop.in",
      customer_details: { email: "c@shop.in" },
      billing_details: { email: "b@shop.in" },
      receipt_email: null,
    },
    "b@shop.in",
  ],
  [
    {
      customer_email: "d@shop.in",
      customer_details: { email: "c@shop.in" },
      billing_details: { email: "" },
    },
    "c@shop.in",
  ],
  [{ receipt_email: "Meera.Shah@Shop.IN" }, "meera.shah@shop.in"],
  [{ amount: 1200 }, null],
  [
    { receipt_email: 42, billing_details: "none", customer_details: null },
    null,
  ],
])("Stripe: the customer email in %j is %s", (object, email) => {
  expect(stripe(object)).toBe(email);
});

test("Stripe: a thin event has a type and an ID and no customer email", () => {
  expect(
    read(
      "stripe",
      '{"id":"evt_1","type":"v1.billing.meter.error_report_triggered"}',
    ).customerEmail,
  ).toBeNull();
});

test.each([
  ["X-Shopify-Topic", "X-Shopify-Webhook-Id"],
  ["x-shopify-topic", "x-shopify-webhook-id"],
  ["X-SHOPIFY-TOPIC", "X-SHOPIFY-WEBHOOK-ID"],
])("Shopify: the type and the ID are in the headers %s and %s", (topic, id) => {
  expect(
    read("shopify", '{"id":1,"type":"not this one"}', {
      [topic]: "orders/create",
      [id]: "b54557e4",
    }),
  ).toMatchObject({
    type: "orders/create",
    senderEventId: "b54557e4",
  });
});

test.each([
  [
    {
      email: "a@shop.in",
      contact_email: "b@shop.in",
      customer: { email: "c@shop.in" },
    },
    "a@shop.in",
  ],
  [
    { email: "", contact_email: "b@shop.in", customer: { email: "c@shop.in" } },
    "b@shop.in",
  ],
  [
    { email: null, contact_email: null, customer: { email: "C@Shop.in" } },
    "c@shop.in",
  ],
  [{ email: null, customer: null }, null],
])("Shopify: the customer email in %j is %s", (body, email) => {
  expect(shopify(body)).toBe(email);
});

test.each([
  ["X-GitHub-Event", "X-GitHub-Delivery"],
  ["x-github-event", "x-github-delivery"],
])(
  "GitHub: the type and the ID are in the headers %s and %s, and no email is read",
  (event, delivery) => {
    const body =
      '{"email":"a@shop.in","customer":{"email":"b@shop.in"},"pusher":{"email":"c@shop.in"}}';
    expect(
      read("github", body, { [event]: "push", [delivery]: "72d3162e" }),
    ).toMatchObject({
      type: "push",
      senderEventId: "72d3162e",
      customerEmail: null,
    });
  },
);

test.each([
  "application/x-www-form-urlencoded",
  "Application/X-WWW-Form-Urlencoded; charset=utf-8",
])("GitHub: a body sent as %s is the JSON in its field payload", (type) => {
  const json = '{"zen":"50% + ₹1 & more"}';
  const headers = { "Content-Type": type, "X-GitHub-Event": "ping" };
  const form = new URLSearchParams({ payload: json }).toString();
  expect(read("github", form, headers)).toMatchObject({
    bodyText: json,
    type: "ping",
  });
  expect(read("other", form, headers).bodyText).toBe(form);
  expect(read("github", json, { ...headers, "Content-Type": "" })).toEqual(
    read("github", form, headers),
  );
});

test.each([
  ["a=1&b=2", "a=1&b=2"],
  ["payload=fix+refund", "fix refund"],
  ["payload=a%00b", null],
])("GitHub: the text of the form %s is %j", (form, bodyText) => {
  const headers = { "Content-Type": "application/x-www-form-urlencoded" };
  expect(read("github", form, headers)).toEqual({ bodyText, ...nothing });
});

test("Other: nothing is read, whatever the event holds", () => {
  const body =
    '{"id":"WH-1","type":"PAYMENT.SALE","email":"a@shop.in","data":{"object":{"receipt_email":"b@shop.in"}}}';
  const headers = {
    "X-Shopify-Topic": "orders/create",
    "X-GitHub-Event": "push",
    "X-GitHub-Delivery": "1",
  };
  expect(read("other", body, headers)).toEqual({ bodyText: body, ...nothing });
});

test.each(["amount=1200&currency=inr", "", '{"id":"evt_1",'])(
  "a body that is not JSON (%j) has its text and nothing else",
  (body) => {
    const headers = {
      "X-Shopify-Topic": "orders/create",
      "X-Shopify-Webhook-Id": "1",
    };
    expect(read("stripe", body)).toEqual({ bodyText: body, ...nothing });
    expect(read("shopify", body, headers)).toEqual({
      bodyText: body,
      ...nothing,
    });
  },
);

test.each(["null", "7", '"evt_1"', "[]"])(
  "JSON that is not an object (%s) has nothing to read",
  (body) => {
    expect(read("stripe", body)).toEqual({ bodyText: body, ...nothing });
  },
);

test("a body that is not valid UTF-8 is read as windows-1252", () => {
  expect(read("stripe", Uint8Array.of(0x4a, 0x6f, 0x73, 0xe9))).toEqual({
    bodyText: "José",
    ...nothing,
  });
});

test("a zero byte, which Postgres cannot keep in text, leaves only that text empty", () => {
  expect(read("stripe", "a\0b")).toEqual({ bodyText: null, ...nothing });
  expect(
    read(
      "stripe",
      String.raw`{"id":"evt\u0000","type":"charge.refunded","data":{"object":{"receipt_email":"a\u0000@shop.in","customer_email":"d@shop.in"}}}`,
    ),
  ).toMatchObject({
    type: "charge.refunded",
    senderEventId: null,
    customerEmail: "d@shop.in",
  });
});
