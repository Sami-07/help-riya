import { randomBytes, randomUUID } from "node:crypto";
import { createToken } from "./account.ts";
import type { SampleEvent, SenderKind } from "./generated/client.ts";

type Sample = {
  kind: SenderKind;
  name: string;
  /** The turn decides the order, its customer and what they bought. */
  write: (turn: number) => { headers: Record<string, string>; body: object };
};

export const sampleEvents = {
  // https://docs.stripe.com/api/payment_intents/object
  payment_succeeded: {
    kind: "stripe",
    name: "Payment succeeded",
    write: (turn) => {
      const { number, customer, paise, stripeIds } = orderOf(turn);
      return stripeEvent("payment_intent.succeeded", {
        id: stripeIds.payment,
        object: "payment_intent",
        amount: paise,
        amount_capturable: 0,
        amount_details: { tip: {} },
        amount_received: paise,
        application: null,
        application_fee_amount: null,
        automatic_payment_methods: { enabled: true },
        canceled_at: null,
        cancellation_reason: null,
        capture_method: "automatic",
        client_secret: `${stripeIds.payment}_secret_${createToken()}`,
        confirmation_method: "automatic",
        created: nowInSeconds(),
        currency: "inr",
        customer: customer.stripeId,
        description: `Order #${number}`,
        last_payment_error: null,
        latest_charge: stripeIds.charge,
        livemode: false,
        metadata: { order_id: number },
        next_action: null,
        on_behalf_of: null,
        payment_method: stripeIds.card,
        payment_method_options: {
          card: {
            installments: null,
            mandate_options: null,
            network: null,
            request_three_d_secure: "automatic",
          },
        },
        payment_method_types: ["card"],
        processing: null,
        receipt_email: customer.email,
        review: null,
        setup_future_usage: null,
        shipping: null,
        statement_descriptor: null,
        statement_descriptor_suffix: null,
        status: "succeeded",
        transfer_data: null,
        transfer_group: null,
      });
    },
  },
  // https://docs.stripe.com/api/checkout/sessions/object
  checkout_completed: {
    kind: "stripe",
    name: "Checkout completed",
    write: (turn) => {
      const { number, customer, paise, stripeIds } = orderOf(turn);
      const created = nowInSeconds();
      return stripeEvent("checkout.session.completed", {
        id: `cs_test_${createToken()}`,
        object: "checkout.session",
        after_expiration: null,
        allow_promotion_codes: null,
        amount_subtotal: paise,
        amount_total: paise,
        automatic_tax: { enabled: false, liability: null, status: null },
        billing_address_collection: null,
        cancel_url: null,
        client_reference_id: number,
        collected_information: null,
        consent: null,
        consent_collection: null,
        created,
        currency: "inr",
        custom_fields: [],
        custom_text: { shipping_address: null, submit: null },
        customer: customer.stripeId,
        customer_creation: "if_required",
        customer_details: {
          address: { ...NO_STRIPE_ADDRESS, country: "IN" },
          business_name: null,
          email: customer.email,
          individual_name: null,
          name: customer.name,
          phone: null,
          tax_exempt: "none",
          tax_ids: [],
        },
        customer_email: null,
        expires_at: created + 24 * 60 * 60,
        invoice: null,
        invoice_creation: {
          enabled: false,
          invoice_data: {
            account_tax_ids: null,
            custom_fields: null,
            description: null,
            footer: null,
            issuer: null,
            metadata: {},
            rendering_options: null,
          },
        },
        livemode: false,
        locale: null,
        metadata: { order_id: number },
        mode: "payment",
        payment_intent: stripeIds.payment,
        payment_link: null,
        payment_method_collection: "always",
        payment_method_options: {},
        payment_method_types: ["card"],
        payment_status: "paid",
        phone_number_collection: { enabled: false },
        recovered_from: null,
        setup_intent: null,
        shipping_address_collection: null,
        shipping_cost: null,
        shipping_options: [],
        status: "complete",
        submit_type: null,
        subscription: null,
        success_url: "https://example.com/success",
        total_details: {
          amount_discount: 0,
          amount_shipping: 0,
          amount_tax: 0,
        },
        return_url: null,
        ui_mode: "hosted_page",
        url: null,
      });
    },
  },
  // Not refund.created, which has no email in it: https://docs.stripe.com/api/charges/object
  refund_created: {
    kind: "stripe",
    name: "Refund created",
    write: (turn) => {
      const { number, customer, paise, stripeIds } = orderOf(turn);
      return stripeEvent("charge.refunded", {
        id: stripeIds.charge,
        object: "charge",
        amount: paise,
        amount_captured: paise,
        amount_refunded: paise,
        application: null,
        application_fee: null,
        application_fee_amount: null,
        balance_transaction: stripeIds.balance,
        billing_details: {
          address: { ...NO_STRIPE_ADDRESS, country: "IN" },
          email: customer.email,
          name: customer.name,
          phone: null,
        },
        calculated_statement_descriptor: "CATCHUP SAMPLE SHOP",
        captured: true,
        created: nowInSeconds() - 60 * 60,
        currency: "inr",
        customer: customer.stripeId,
        description: `Order #${number}`,
        disputed: false,
        failure_balance_transaction: null,
        failure_code: null,
        failure_message: null,
        fraud_details: {},
        livemode: false,
        metadata: { order_id: number },
        on_behalf_of: null,
        outcome: {
          network_status: "approved_by_network",
          reason: null,
          risk_level: "normal",
          risk_score: 32,
          seller_message: "Payment complete.",
          type: "authorized",
        },
        paid: true,
        payment_intent: stripeIds.payment,
        payment_method: stripeIds.card,
        payment_method_details: {
          card: {
            brand: "visa",
            checks: {
              address_line1_check: null,
              address_postal_code_check: null,
              cvc_check: "pass",
            },
            country: "IN",
            exp_month: 3,
            exp_year: 2030,
            fingerprint: "CatchupSample000",
            funding: "credit",
            installments: null,
            last4: "4242",
            mandate: null,
            network: "visa",
            three_d_secure: null,
            wallet: null,
          },
          type: "card",
        },
        receipt_email: customer.email,
        receipt_number: null,
        receipt_url: null,
        refunded: true,
        review: null,
        shipping: null,
        source_transfer: null,
        statement_descriptor: null,
        statement_descriptor_suffix: null,
        status: "succeeded",
        transfer_data: null,
        transfer_group: null,
      });
    },
  },
  // https://shopify.dev/docs/api/webhooks/2026-10 (orders/create)
  order_created: {
    kind: "shopify",
    name: "Order created",
    write: (turn) => shopifyOrder("orders/create", turn, shopifyTime()),
  },
  // https://shopify.dev/docs/api/webhooks/2026-10 (orders/updated)
  order_updated: {
    kind: "shopify",
    name: "Order updated",
    write: (turn) =>
      shopifyOrder("orders/updated", turn, shopifyTime(HOUR_MS), {
        note: "Please leave it with the neighbour",
      }),
  },
  // https://shopify.dev/docs/api/webhooks/2026-10 (orders/cancelled)
  order_cancelled: {
    kind: "shopify",
    name: "Order cancelled",
    write: (turn) =>
      shopifyOrder("orders/cancelled", turn, shopifyTime(HOUR_MS), {
        cancelled_at: shopifyTime(),
        cancel_reason: "customer",
        financial_status: "voided",
      }),
  },
  // https://docs.github.com/en/webhooks/webhook-events-and-payloads#push
  code_merged: {
    kind: "github",
    name: "Code merged into main",
    write: (turn) => githubPush(turn, () => MAIN),
  },
  // https://docs.github.com/en/webhooks/webhook-events-and-payloads#push
  code_pushed: {
    kind: "github",
    name: "Code pushed to another branch",
    write: (turn) => githubPush(turn, ({ branch }) => branch),
  },
} satisfies Record<SampleEvent, Sample>;

const FIRST_ORDER = 1042;
const HOUR_MS = 60 * 60 * 1000;
const MAIN = "main";

// Nobody can have an address at example.com: https://www.rfc-editor.org/rfc/rfc2606#section-3
const customers = (
  [
    ["Asha", "Verma"],
    ["Kabir", "Mehta"],
    ["Noor", "Rahman"],
    ["Ishaan", "Gupta"],
    ["Divya", "Nair"],
    ["Rohan", "Kulkarni"],
    ["Fatima", "Sheikh"],
    ["Vikram", "Reddy"],
    ["Ananya", "Iyer"],
    ["Joseph", "Thomas"],
    ["Priya", "Sharma"],
    ["Arnav", "Joshi"],
    ["Zoya", "Khan"],
    ["Harpreet", "Singh"],
    ["Lakshmi", "Menon"],
    ["Dev", "Patel"],
    ["Tara", "Bose"],
    ["Imran", "Ali"],
    ["Sneha", "Desai"],
    ["Nikhil", "Rao"],
  ] as const
).map(([firstName, lastName], index) => ({
  firstName,
  lastName,
  name: `${firstName} ${lastName}`,
  email: `${firstName}.${lastName}@example.com`.toLowerCase(),
  stripeId: `cus_Sample${String(10_000_001 + index)}`,
  shopifyId: 8_000_000_000_001 + index,
}));

const products = [
  { name: "Cotton kurta", rupees: 1499 },
  { name: "Steel water bottle", rupees: 649 },
  { name: "Canvas backpack", rupees: 2199 },
];

function orderOf(turn: number) {
  const number = String(FIRST_ORDER + turn);
  const { name, rupees } = inTurn(products, turn);
  const id = `3Sample${number.padStart(17, "0")}`;
  return {
    number,
    customer: inTurn(customers, turn),
    product: name,
    rupees,
    paise: rupees * 100,
    stripeIds: {
      payment: `pi_${id}`,
      charge: `ch_${id}`,
      card: `pm_${id}`,
      balance: `txn_${id}`,
    },
  };
}

function inTurn<Item>(list: Item[], turn: number) {
  const item = list[turn % list.length];
  if (!item) throw new Error("The list is empty");
  return item;
}

// https://docs.stripe.com/api/events/object
function stripeEvent(type: string, object: object) {
  return {
    headers: {},
    body: {
      id: `evt_${createToken()}`,
      object: "event",
      api_version: "2026-12-16.endive",
      created: nowInSeconds(),
      data: { object },
      livemode: false,
      pending_webhooks: 1,
      request: { id: `req_${createToken()}`, idempotency_key: null },
      type,
    },
  };
}

const NO_STRIPE_ADDRESS = {
  city: null,
  country: null,
  line1: null,
  line2: null,
  postal_code: null,
  state: null,
};

const nowInSeconds = () => Math.floor(Date.now() / 1000);

// The payload and the headers: https://shopify.dev/docs/api/webhooks/2026-10 ("orders/create: Sample Payload") and
// https://shopify.dev/docs/apps/build/webhooks/delivery-structure. The three topics have the same fields.
function shopifyOrder(
  topic: string,
  turn: number,
  createdAt: string,
  changed = {},
) {
  const { number, customer, product, rupees } = orderOf(turn);
  const orderNumber = Number(number);
  const id = 7_000_000_000_000 + orderNumber;
  const lineId = 9_000_000_000_000 + orderNumber;
  const shop = "catchup-sample-shop.myshopify.com";
  const total = rupees.toFixed(2);
  const address = {
    first_name: customer.firstName,
    address1: "12 Sample Street",
    phone: null,
    city: "Bengaluru",
    zip: "560001",
    province: "Karnataka",
    country: "India",
    last_name: customer.lastName,
    address2: null,
    company: null,
    latitude: null,
    longitude: null,
    name: customer.name,
    country_code: "IN",
    province_code: "KA",
  };
  return {
    headers: {
      "X-Shopify-Topic": topic,
      "X-Shopify-Shop-Domain": shop,
      "X-Shopify-API-Version": "2026-10",
      "X-Shopify-Webhook-Id": randomUUID(),
      "X-Shopify-Event-Id": randomUUID(),
      "X-Shopify-Triggered-At": new Date().toISOString(),
    },
    body: {
      id,
      admin_graphql_api_id: `gid://shopify/Order/${String(id)}`,
      app_id: null,
      browser_ip: null,
      buyer_accepts_marketing: false,
      cancel_reason: null,
      cancelled_at: null,
      cart_token: null,
      checkout_token: null,
      client_details: null,
      closed_at: null,
      confirmation_number: null,
      confirmed: true,
      contact_email: customer.email,
      created_at: createdAt,
      currency: "INR",
      current_shipping_price_set: moneySet("0.00"),
      current_subtotal_price: total,
      current_subtotal_price_set: moneySet(total),
      current_total_additional_fees_set: null,
      current_total_discounts: "0.00",
      current_total_discounts_set: moneySet("0.00"),
      current_total_duties_set: null,
      current_total_price: total,
      current_total_price_set: moneySet(total),
      current_total_tax: "0.00",
      current_total_tax_set: moneySet("0.00"),
      customer_locale: "en",
      device_id: null,
      discount_codes: [],
      duties_included: false,
      email: customer.email,
      estimated_taxes: false,
      financial_status: "paid",
      fulfillment_status: null,
      landing_site: null,
      landing_site_ref: null,
      location_id: null,
      merchant_business_entity_id: null,
      merchant_of_record_app_id: null,
      name: `#${number}`,
      note: null,
      note_attributes: [],
      number: orderNumber - 1000,
      order_number: orderNumber,
      order_status_url: `https://${shop}/orders/${String(id)}`,
      original_total_additional_fees_set: null,
      original_total_duties_set: null,
      payment_gateway_names: ["bogus"],
      phone: null,
      po_number: null,
      presentment_currency: "INR",
      processed_at: createdAt,
      reference: null,
      referring_site: null,
      source_identifier: null,
      source_name: "web",
      source_url: null,
      subtotal_price: total,
      subtotal_price_set: moneySet(total),
      tags: "",
      tax_exempt: false,
      tax_lines: [],
      taxes_included: false,
      test: true,
      token: createToken(),
      total_cash_rounding_payment_adjustment_set: moneySet("0.00"),
      total_cash_rounding_refund_adjustment_set: moneySet("0.00"),
      total_discounts: "0.00",
      total_discounts_set: moneySet("0.00"),
      total_line_items_price: total,
      total_line_items_price_set: moneySet(total),
      total_outstanding: "0.00",
      total_price: total,
      total_price_set: moneySet(total),
      total_shipping_price_set: moneySet("0.00"),
      total_tax: "0.00",
      total_tax_set: moneySet("0.00"),
      total_tip_received: "0.00",
      total_weight: 400,
      updated_at: shopifyTime(),
      user_id: null,
      billing_address: address,
      customer: {
        id: customer.shopifyId,
        created_at: null,
        updated_at: null,
        first_name: customer.firstName,
        last_name: customer.lastName,
        state: "disabled",
        note: null,
        verified_email: true,
        multipass_identifier: null,
        tax_exempt: false,
        email: customer.email,
        phone: null,
        currency: "INR",
        tax_exemptions: [],
        admin_graphql_api_id: `gid://shopify/Customer/${String(customer.shopifyId)}`,
        default_address: {
          id: customer.shopifyId + 1_000_000,
          customer_id: customer.shopifyId,
          first_name: customer.firstName,
          last_name: customer.lastName,
          company: null,
          address1: address.address1,
          address2: null,
          city: address.city,
          province: address.province,
          country: address.country,
          zip: address.zip,
          phone: null,
          name: customer.name,
          province_code: address.province_code,
          country_code: address.country_code,
          country_name: address.country,
          default: true,
        },
      },
      discount_applications: [],
      fulfillments: [],
      line_items: [
        {
          id: lineId,
          admin_graphql_api_id: `gid://shopify/LineItem/${String(lineId)}`,
          attributed_staffs: [],
          current_quantity: 1,
          fulfillable_quantity: 1,
          fulfillment_service: "manual",
          fulfillment_status: null,
          gift_card: false,
          grams: 400,
          name: product,
          price: total,
          price_set: moneySet(total),
          product_exists: true,
          product_id: 6_000_000_000_000 + rupees,
          properties: [],
          quantity: 1,
          requires_shipping: true,
          sales_line_item_group_id: null,
          selling_plan_id: null,
          sku: `SAMPLE-${String(rupees)}`,
          taxable: true,
          title: product,
          total_discount: "0.00",
          total_discount_set: moneySet("0.00"),
          variant_id: null,
          variant_inventory_management: null,
          variant_title: null,
          vendor: null,
          tax_lines: [],
          duties: [],
          discount_allocations: [],
        },
      ],
      payment_terms: null,
      refunds: [],
      shipping_address: address,
      shipping_lines: [
        {
          id: lineId + 1_000_000,
          carrier_identifier: null,
          code: null,
          current_discounted_price_set: moneySet("0.00"),
          discounted_price: "0.00",
          discounted_price_set: moneySet("0.00"),
          is_removed: false,
          phone: null,
          price: "0.00",
          price_set: moneySet("0.00"),
          requested_fulfillment_service_id: null,
          source: "shopify",
          title: "Free shipping",
          tax_lines: [],
          discount_allocations: [],
        },
      ],
      returns: [],
      line_item_groups: [],
      ...changed,
    },
  };
}

function moneySet(amount: string) {
  const money = { amount, currency_code: "INR" };
  return { shop_money: money, presentment_money: money };
}

/** Such as "2026-12-25T18:30:00+05:30", the time in India. */
function shopifyTime(agoMs = 0) {
  const inIndia = new Date(Date.now() - agoMs + 5.5 * HOUR_MS);
  return `${inIndia.toISOString().slice(0, 19)}+05:30`;
}

const repositories = [
  {
    id: 900_000_101,
    name: "orders-app",
    message: "fix refund rounding",
    branch: "refund-rounding",
    file: "src/refunds.ts",
  },
  {
    id: 900_000_102,
    name: "inventory-app",
    message: "count returned items as stock",
    branch: "returned-items",
    file: "src/stock.ts",
  },
];

// https://docs.github.com/en/webhooks/webhook-events-and-payloads#push. It does not list the fields of the repository, a
// commit and a user, which are from GitHub's example payloads:
// https://github.com/octokit/webhooks/blob/main/payload-examples/api.github.com/push/with-new-branch.payload.json
function githubPush(
  turn: number,
  branchOf: (repository: (typeof repositories)[number]) => string,
) {
  const repository = inTurn(repositories, turn);
  const { id, name, message, file } = repository;
  const owner = githubUser("catchup-sample-shop", 900_000_001);
  const author = {
    name: "arjun-dev",
    email: "arjun@example.com",
    username: "arjun-dev",
  };
  const fullName = `${owner.login}/${name}`;
  const webUrl = `https://github.com/${fullName}`;
  const apiUrl = `https://api.github.com/repos/${fullName}`;
  const [before, after, tree] = [newHash(), newHash(), newHash()];
  const now = new Date();
  const commit = {
    id: after,
    tree_id: tree,
    distinct: true,
    message,
    timestamp: now.toISOString(),
    url: `${webUrl}/commit/${after}`,
    author,
    committer: author,
    added: [],
    removed: [],
    modified: [file],
  };
  return {
    headers: {
      "User-Agent": "GitHub-Hookshot/catchup-sample",
      "X-GitHub-Event": "push",
      "X-GitHub-Delivery": randomUUID(),
      "X-GitHub-Hook-ID": "900000201",
      "X-GitHub-Hook-Installation-Target-Type": "repository",
      "X-GitHub-Hook-Installation-Target-ID": String(id),
    },
    body: {
      ref: `refs/heads/${branchOf(repository)}`,
      before,
      after,
      repository: {
        id,
        node_id: `R_sample${String(id)}`,
        name,
        full_name: fullName,
        private: true,
        owner: { name: owner.login, email: "shop@example.com", ...owner },
        html_url: webUrl,
        description: null,
        fork: false,
        url: webUrl,
        forks_url: `${apiUrl}/forks`,
        keys_url: `${apiUrl}/keys{/key_id}`,
        collaborators_url: `${apiUrl}/collaborators{/collaborator}`,
        teams_url: `${apiUrl}/teams`,
        hooks_url: `${apiUrl}/hooks`,
        issue_events_url: `${apiUrl}/issues/events{/number}`,
        events_url: `${apiUrl}/events`,
        assignees_url: `${apiUrl}/assignees{/user}`,
        branches_url: `${apiUrl}/branches{/branch}`,
        tags_url: `${apiUrl}/tags`,
        blobs_url: `${apiUrl}/git/blobs{/sha}`,
        git_tags_url: `${apiUrl}/git/tags{/sha}`,
        git_refs_url: `${apiUrl}/git/refs{/sha}`,
        trees_url: `${apiUrl}/git/trees{/sha}`,
        statuses_url: `${apiUrl}/statuses/{sha}`,
        languages_url: `${apiUrl}/languages`,
        stargazers_url: `${apiUrl}/stargazers`,
        contributors_url: `${apiUrl}/contributors`,
        subscribers_url: `${apiUrl}/subscribers`,
        subscription_url: `${apiUrl}/subscription`,
        commits_url: `${apiUrl}/commits{/sha}`,
        git_commits_url: `${apiUrl}/git/commits{/sha}`,
        comments_url: `${apiUrl}/comments{/number}`,
        issue_comment_url: `${apiUrl}/issues/comments{/number}`,
        contents_url: `${apiUrl}/contents/{+path}`,
        compare_url: `${apiUrl}/compare/{base}...{head}`,
        merges_url: `${apiUrl}/merges`,
        archive_url: `${apiUrl}/{archive_format}{/ref}`,
        downloads_url: `${apiUrl}/downloads`,
        issues_url: `${apiUrl}/issues{/number}`,
        pulls_url: `${apiUrl}/pulls{/number}`,
        milestones_url: `${apiUrl}/milestones{/number}`,
        notifications_url: `${apiUrl}/notifications{?since,all,participating}`,
        labels_url: `${apiUrl}/labels{/name}`,
        releases_url: `${apiUrl}/releases{/id}`,
        deployments_url: `${apiUrl}/deployments`,
        created_at: 1_790_000_000,
        updated_at: now.toISOString(),
        pushed_at: nowInSeconds(),
        git_url: `git://github.com/${fullName}.git`,
        ssh_url: `git@github.com:${fullName}.git`,
        clone_url: `${webUrl}.git`,
        svn_url: webUrl,
        homepage: null,
        size: 0,
        stargazers_count: 0,
        watchers_count: 0,
        language: "TypeScript",
        has_issues: true,
        has_projects: true,
        has_downloads: true,
        has_wiki: true,
        has_pages: false,
        forks_count: 0,
        mirror_url: null,
        archived: false,
        disabled: false,
        open_issues_count: 0,
        license: null,
        is_template: false,
        web_commit_signoff_required: false,
        topics: [],
        visibility: "private",
        forks: 0,
        open_issues: 0,
        watchers: 0,
        default_branch: MAIN,
        stargazers: 0,
        master_branch: MAIN,
        custom_properties: {},
      },
      pusher: { name: author.name, email: author.email },
      sender: githubUser(author.username, 900_000_002),
      created: false,
      deleted: false,
      forced: false,
      base_ref: null,
      compare: `${webUrl}/compare/${before.slice(0, 12)}...${after.slice(0, 12)}`,
      commits: [commit],
      head_commit: commit,
    },
  };
}

function githubUser(login: string, id: number) {
  const url = `https://api.github.com/users/${login}`;
  return {
    login,
    id,
    node_id: `U_sample${String(id)}`,
    avatar_url: `https://avatars.githubusercontent.com/u/${String(id)}?v=4`,
    gravatar_id: "",
    url,
    html_url: `https://github.com/${login}`,
    followers_url: `${url}/followers`,
    following_url: `${url}/following{/other_user}`,
    gists_url: `${url}/gists{/gist_id}`,
    starred_url: `${url}/starred{/owner}{/repo}`,
    subscriptions_url: `${url}/subscriptions`,
    organizations_url: `${url}/orgs`,
    repos_url: `${url}/repos`,
    events_url: `${url}/events{/privacy}`,
    received_events_url: `${url}/received_events`,
    type: "User",
    site_admin: false,
  };
}

const newHash = () => randomBytes(20).toString("hex");
