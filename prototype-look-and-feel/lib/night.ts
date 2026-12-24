// PROTOTYPE data. Everything here is made up and lives in memory only.
import { at, hm, span, when } from "./time";

export type SenderName = "Stripe" | "Shopify" | "GitHub";
export const SENDERS: SenderName[] = ["Stripe", "Shopify", "GitHub"];
export type DeliveryState = "delivered" | "retrying" | "held" | "stuck";

export type Line = {
  at: number;
  label: string;
  ok?: boolean;
  reply?: string;
  ms?: number;
  body?: string;
};

export type Delivery = { appId: string; state: DeliveryState; lines: Line[] };
export type Customer = { name: string; email: string };
export type Git = { repo: string; ref: string; author: string; message: string };

export type Ev = {
  id: string;
  senderId: string;
  sender: SenderName;
  type: string;
  title: string;
  receivedAt: number;
  customer?: Customer;
  order?: string;
  amount?: number;
  git?: Git;
  big?: boolean;
  outageId?: string;
  deliveries: Delivery[];
};

export type App = {
  id: string;
  name: string;
  url: string;
  test: boolean;
  senders: SenderName[];
  repo?: string;
  waitMinutes: number;
  pausedByYouAt?: number;
};

export type Merge = { at: number; title: string; author: string; repo: string };
export type Step = { at: number; text: string };
export type Outage = {
  id: string;
  appId: string;
  start: number;
  pausedAt: number;
  end?: number;
  lastReply: string;
  steps: Step[];
};
export type Message = {
  at: number;
  label: "Action needed" | "Resolved";
  subject: string;
  body: string;
  emailed: boolean;
};

export type Night = {
  key: string;
  now: number;
  apps: App[];
  merges: Merge[];
  outages: Outage[];
  events: Ev[];
  messages: Message[];
};

export const SCENARIOS = [
  { key: "recovered", name: "Morning after, all recovered" },
  { key: "stuck", name: "Morning after, 2 events stuck" },
  { key: "failing", name: "App failing right now" },
  { key: "normal", name: "Normal day" },
  { key: "empty", name: "Brand-new login, no data" },
  { key: "messy", name: "Messy night, hundreds of events" },
] as const;
export type ScenarioKey = (typeof SCENARIOS)[number]["key"];

const DAY = 86_400_000;
const MIN = 60_000;

type Rand = () => number;
function seeded(seed: number): Rand {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const int = (rand: Rand, from: number, to: number) => from + Math.floor(rand() * (to - from + 1));
const chars = (rand: Rand, n: number, alphabet = "abcdefghijklmnopqrstuvwxyz0123456789") =>
  Array.from({ length: n }, () => alphabet.charAt(Math.floor(rand() * alphabet.length))).join("");
function pick<T>(rand: Rand, list: readonly [T, ...T[]]): T {
  return list[Math.floor(rand() * list.length)] ?? list[0];
}

const CUSTOMERS: Customer[] = [
  "Priya Nair", "Arjun Mehta", "Kavya Reddy", "Rohan Gupta", "Ananya Iyer", "Vikram Bose", "Sneha Kulkarni",
  "Aditya Rao", "Meera Pillai", "Karthik Menon", "Divya Sharma", "Rahul Verma", "Pooja Desai", "Siddharth Joshi",
  "Neha Kapoor", "Imran Sheikh", "Fatima Ansari", "Tanvi Bhatt", "Nikhil Chatterjee", "Lakshmi Venkataraman",
].map((name) => ({ name, email: `${name.toLowerCase().replace(" ", ".")}@example.com` }));
const customer = (i: number) => CUSTOMERS[i % CUSTOMERS.length];

type Kind = { sender: SenderName; type: string; title: (amount: string, order: string) => string };
const PAYMENT: Kind = { sender: "Stripe", type: "payment_intent.succeeded", title: (a) => `Payment of ₹${a} succeeded` };
const CHECKOUT: Kind = { sender: "Stripe", type: "checkout.session.completed", title: (a) => `Checkout of ₹${a} completed` };
const REFUND: Kind = { sender: "Stripe", type: "refund.created", title: (a) => `Refund of ₹${a} created` };
const ORDER_NEW: Kind = { sender: "Shopify", type: "orders/create", title: (_, o) => `Order #${o} created` };
const ORDER_UPDATED: Kind = { sender: "Shopify", type: "orders/updated", title: (_, o) => `Order #${o} updated` };
const ORDER_CANCELLED: Kind = { sender: "Shopify", type: "orders/cancelled", title: (_, o) => `Order #${o} cancelled` };
const PUSH: Kind = { sender: "GitHub", type: "push", title: () => "" };

const STACK =
  "TypeError: Cannot read properties of undefined (reading 'toFixed')\n" +
  "    at roundRefund (/srv/orders/src/refunds.js:41:27)\n" +
  "    at handleRefundCreated (/srv/orders/src/handlers/stripe.js:118:19)\n" +
  "    at /srv/orders/src/webhooks.js:52:11";

function makeEvent(rand: Rand, receivedAt: number, kind: Kind, who: Customer | undefined, git?: Git): Ev {
  const amount = int(rand, 5, 96) * 50;
  const order = String(int(rand, 1040, 1990));
  const senderId =
    kind.sender === "Stripe"
      ? `evt_1${chars(rand, 23, "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz0123456789")}`
      : `${chars(rand, 8, "0123456789abcdef")}-${chars(rand, 4, "0123456789abcdef")}-${chars(rand, 4, "0123456789abcdef")}-${chars(rand, 12, "0123456789abcdef")}`;
  const title = git
    ? git.ref === "refs/heads/main"
      ? `Code merged into main: '${git.message}'`
      : `Code pushed to another branch: ${git.ref.replace("refs/heads/", "")}`
    : kind.title(amount.toLocaleString("en-IN"), order);
  return {
    id: `evt_${chars(rand, 12)}`,
    senderId,
    sender: kind.sender,
    type: kind.type,
    title,
    receivedAt,
    customer: kind.sender === "GitHub" ? undefined : who,
    order: kind.sender === "GitHub" ? undefined : order,
    amount: kind.sender === "GitHub" ? undefined : amount,
    git,
    deliveries: [],
  };
}

const okLine = (rand: Rand, t: number, label: string): Line => ({
  at: t,
  label,
  ok: true,
  reply: "200 OK",
  ms: int(rand, 80, 420),
});

function otherDelivery(rand: Rand, app: App, ev: Ev): Delivery {
  if (app.pausedByYouAt && ev.receivedAt > app.pausedByYouAt) {
    return {
      appId: app.id,
      state: "held",
      lines: [{ at: ev.receivedAt, label: `Arrived while you had ${app.name} paused. Held.` }],
    };
  }
  return { appId: app.id, state: "delivered", lines: [okLine(rand, ev.receivedAt + int(rand, 40, 300), "First try")] };
}

type OutageSpec = {
  id: string;
  appId: string;
  start: number;
  end?: number;
  reply: string;
  counts: Partial<Record<SenderName, number>>;
  customers: number;
  stuckRefunds?: number;
  repo?: string;
};

const TRY_NAMES = ["First try", "Second try", "Third try", "Fourth try", "Fifth try"];
const OFFSET: Record<SenderName, number> = { Stripe: 0, Shopify: 71_000, GitHub: 451_000 };

function addOutage(n: Night, rand: Rand, spec: OutageSpec) {
  const app = n.apps.find((a) => a.id === spec.appId);
  if (!app) return { total: 0, stuckAt: 0 };
  const failMs = spec.reply.startsWith("no answer") ? 10_000 : int(rand, 2, 9);
  const fail = (t: number, label: string): Line => ({ at: t, label, ok: false, reply: spec.reply, ms: failMs });
  const steps: Step[] = [{ at: spec.start, text: `First failed try. ${app.name} replied: ${spec.reply}.` }];
  let who = 0;
  let total = 0;
  let tests = 0;
  let firstTest = 0;
  let firstPause = Number.MAX_SAFE_INTEGER;
  let lastDelivered = 0;
  let stuckAt = 0;
  let stuckLeft = spec.stuckRefunds ?? 0;

  SENDERS.forEach((sender, si) => {
    const count = spec.counts[sender] ?? 0;
    if (count === 0) return;
    const pair = `${sender} → ${app.name}`;
    const t0 = spec.start + OFFSET[sender];
    const pausedAt = count >= 2 ? t0 + 14_000 : t0 + 70_000;
    const until = (spec.end ?? n.now) - 8_000;
    const times = [t0, ...(count >= 2 ? [t0 + 14_000] : [])];
    while (times.length < count) times.push(int(rand, pausedAt + 3_000, until));
    times.sort((a, b) => a - b);
    firstPause = Math.min(firstPause, pausedAt);

    const held = times.map((t, i) => {
      const kind =
        sender === "Stripe"
          ? i === 4 || i === 9 || i === 13
            ? REFUND
            : pick(rand, [PAYMENT, PAYMENT, CHECKOUT])
          : sender === "Shopify"
            ? pick(rand, [ORDER_NEW, ORDER_NEW, ORDER_UPDATED, ORDER_CANCELLED])
            : PUSH;
      const git =
        sender === "GitHub"
          ? { repo: spec.repo ?? "mithai-box/storefront", ref: "refs/heads/fix/coupon-typo", author: "kavya-r", message: "fix coupon typo" }
          : undefined;
      const ev = makeEvent(rand, t, kind, customer(who++ % spec.customers), git);
      ev.outageId = spec.id;
      const lines: Line[] =
        i === 0
          ? [fail(t, "First try"), fail(t + 10_000, "Second try"), ...(count === 1 ? [fail(t + 70_000, "Third try")] : [])]
          : i === 1
            ? [fail(t, "First try")]
            : [];
      lines.push(
        t <= pausedAt
          ? { at: pausedAt + 1, label: `Held. We paused ${pair} after 3 failed tries in a row.` }
          : { at: t, label: `Arrived while ${pair} was paused. Held.` },
      );
      const mine: Delivery = { appId: app.id, state: "held", lines };
      ev.deliveries = n.apps
        .filter((a) => a.senders.includes(sender))
        .map((a) => (a.id === app.id ? mine : otherDelivery(rand, a, ev)));
      return { ev, mine };
    });
    if (held[0] && held[0].ev.type === "orders/create") held[0].ev.big = true;
    else if (held[2] && sender === "Shopify") {
      held[2].ev.type = "orders/create";
      held[2].ev.title = `Order #${held[2].ev.order} created`;
      held[2].ev.big = true;
    }

    const pairEnd = spec.end === undefined ? undefined : spec.end + si * 9_000;
    let k = 0;
    for (let t = pausedAt + MIN; t < (pairEnd ?? n.now); t += MIN) {
      const waiting = held.filter((h) => h.ev.receivedAt <= t);
      const chosen = waiting[k++ % waiting.length];
      if (!chosen) continue;
      chosen.mine.lines.push(fail(t, "Sent as a test"));
      tests++;
      if (firstTest === 0 || t < firstTest) firstTest = t;
    }

    steps.push({ at: pausedAt, text: `3 failed tries in a row. We paused ${pair} and started holding its events.` });
    total += count;
    n.events.push(...held.map((h) => h.ev));
    if (pairEnd === undefined) return;

    const tester = held[k % held.length];
    held.forEach((h, i) => {
      const sentAt = h === tester ? pairEnd : pairEnd + 1_000 + Math.floor(i / 3) * 600;
      if (h.ev.type === "refund.created" && stuckLeft > 0) {
        stuckLeft--;
        [0, 10_000, 70_000, 370_000, 2_170_000].forEach((gap, tryNo) => {
          h.mine.lines.push({
            at: sentAt + gap,
            label: TRY_NAMES[tryNo] ?? "Try",
            ok: false,
            reply: "500 Internal Server Error",
            ms: int(rand, 18, 60),
            body: STACK,
          });
        });
        stuckAt = sentAt + 2_170_000;
        h.mine.lines.push({ at: stuckAt + 1, label: "Stuck. It failed 5 times, so we stopped trying." });
        h.mine.state = "stuck";
        return;
      }
      h.mine.lines.push(okLine(rand, sentAt, h === tester ? "Sent as a test" : "Sent when the app answered again"));
      h.mine.state = "delivered";
      lastDelivered = Math.max(lastDelivered, sentAt);
    });
    for (const h of held) h.mine.lines.sort((a, b) => a.at - b.at);
  });

  if (tests > 0) {
    steps.push({
      at: firstTest,
      text:
        spec.end === undefined
          ? `We send one waiting event as a test every minute. ${tests} test${tests === 1 ? " has" : "s have"} failed so far.`
          : `We sent one waiting event as a test every minute. ${tests} test${tests === 1 ? "" : "s"} failed.`,
    });
  }
  const stuck = (spec.stuckRefunds ?? 0) - stuckLeft;
  if (spec.end !== undefined) {
    steps.push({ at: spec.end, text: `A test got through: 200 OK. We started sending the ${total} waiting events.` });
    steps.push({
      at: lastDelivered,
      text:
        stuck > 0
          ? `${total - stuck} of ${total} delivered. ${stuck} kept failing with a different reply: 500 Internal Server Error.`
          : `All ${total} waiting events delivered.`,
    });
    if (stuck > 0) {
      steps.push({ at: stuckAt, text: `${stuck} events had failed 5 times each. We stopped trying them and messaged you.` });
    }
  }
  steps.sort((a, b) => a.at - b.at);
  n.outages.push({
    id: spec.id,
    appId: spec.appId,
    start: spec.start,
    pausedAt: firstPause,
    end: spec.end,
    lastReply: spec.reply,
    steps,
  });
  return { total, stuckAt };
}

function addMerges(n: Night, rand: Rand, merges: Merge[]) {
  n.merges = merges;
  for (const m of merges) {
    if (m.at < n.now - DAY) continue;
    const ev = makeEvent(rand, m.at + 2_000, PUSH, undefined, {
      repo: m.repo,
      ref: "refs/heads/main",
      author: m.author,
      message: m.title,
    });
    ev.deliveries = n.apps.filter((a) => a.senders.includes("GitHub")).map((a) => otherDelivery(rand, a, ev));
    n.events.push(ev);
  }
}

function addBackground(n: Night, rand: Rand, count: number) {
  const from = n.now - DAY;
  const busy = (t: number) => n.outages.some((o) => t > o.start - 2 * MIN && t < (o.end ?? n.now) + 4 * MIN);
  for (let i = 0; i < count; i++) {
    let t = from + Math.floor(rand() * (DAY - 4 * MIN));
    while (busy(t)) t = from + Math.floor(rand() * (DAY - 4 * MIN));
    const kind = pick(rand, [PAYMENT, PAYMENT, CHECKOUT, REFUND, ORDER_NEW, ORDER_NEW, ORDER_UPDATED, ORDER_CANCELLED]);
    const ev = makeEvent(rand, t, kind, customer(int(rand, 0, CUSTOMERS.length - 1)));
    ev.deliveries = n.apps.filter((a) => a.senders.includes(kind.sender)).map((a) => otherDelivery(rand, a, ev));
    n.events.push(ev);
  }
}

const ordersApp = (repo?: string): App => ({
  id: "orders",
  name: "Orders app",
  url: "https://orders.mithaibox.example/webhooks/catchup",
  test: false,
  senders: ["Stripe", "Shopify", "GitHub"],
  repo,
  waitMinutes: 30,
});
const inventoryApp = (): App => ({
  id: "inventory",
  name: "Inventory app",
  url: "https://inventory.mithaibox.example/hooks",
  test: false,
  senders: ["Stripe", "Shopify"],
  waitMinutes: 30,
});

const ORDERS_REPO = "mithai-box/orders-api";
const SHOP_REPO = "mithai-box/storefront";
const NOW = at(8, 52);

function finish(n: Night) {
  n.events.sort((a, b) => b.receivedAt - a.receivedAt);
  return n;
}

function lastNight(key: ScenarioKey, stuckRefunds: number): Night {
  const rand = seeded(7);
  const n: Night = { key, now: NOW, apps: [ordersApp(ORDERS_REPO), inventoryApp()], merges: [], outages: [], events: [], messages: [] };
  const { stuckAt } = addOutage(n, rand, {
    id: "o1",
    appId: "orders",
    start: at(2, 14, 7),
    end: at(2, 34, 12),
    reply: "connection refused",
    counts: { Stripe: 17, Shopify: 13, GitHub: 1 },
    customers: 19,
    stuckRefunds,
  });
  addMerges(n, rand, [
    { at: at(2, 12, 4), title: "fix refund rounding", author: "arjun-dev", repo: ORDERS_REPO },
    { at: at(23, 5, 0, 23), title: "bump stripe sdk to 19.2", author: "meera-k", repo: ORDERS_REPO },
    { at: at(16, 20, 0, 23), title: "new festive banner", author: "kavya-r", repo: SHOP_REPO },
  ]);
  addBackground(n, rand, 378);
  if (stuckRefunds > 0) {
    n.messages.push({
      at: stuckAt,
      label: "Action needed",
      subject: "1 event to Orders app is stuck",
      body: "1 event to Orders app failed 5 times and we stopped trying. More events may get stuck after this one. We will not message you about them again for 24 hours. See the current list here.",
      emailed: true,
    });
  }
  return finish(n);
}

function failingNow(): Night {
  const rand = seeded(11);
  const n: Night = { key: "failing", now: NOW, apps: [ordersApp(), inventoryApp()], merges: [], outages: [], events: [], messages: [] };
  addOutage(n, rand, {
    id: "o1",
    appId: "orders",
    start: at(8, 41, 20),
    reply: "no answer within 10 seconds",
    counts: { Stripe: 6, Shopify: 5, GitHub: 3 },
    customers: 8,
  });
  addMerges(n, rand, [
    { at: at(2, 38), title: "add gift wrap option to checkout", author: "meera-k", repo: ORDERS_REPO },
    { at: at(17, 45, 0, 23), title: "new festive banner", author: "kavya-r", repo: SHOP_REPO },
  ]);
  addBackground(n, rand, 396);
  return finish(n);
}

function normalDay(): Night {
  const rand = seeded(3);
  const n: Night = { key: "normal", now: NOW, apps: [ordersApp(ORDERS_REPO), inventoryApp()], merges: [], outages: [], events: [], messages: [] };
  addMerges(n, rand, [
    { at: at(3, 50), title: "tidy order emails", author: "arjun-dev", repo: ORDERS_REPO },
    { at: at(16, 20, 0, 23), title: "new festive banner", author: "kavya-r", repo: SHOP_REPO },
  ]);
  addBackground(n, rand, 410);
  return finish(n);
}

function messyNight(): Night {
  const rand = seeded(23);
  const orders = ordersApp(ORDERS_REPO);
  orders.url = "https://orders-api-production-7f3c.mithaibox.example/internal/webhooks/v2/catchup/incoming?source=relay";
  const inventory = inventoryApp();
  inventory.name = "Inventory and warehouse sync (Mumbai)";
  inventory.pausedByYouAt = at(7, 40);
  const n: Night = { key: "messy", now: NOW, apps: [orders, inventory], merges: [], outages: [], events: [], messages: [] };
  const periods: [number, number, number, number][] = [
    [at(23, 10, 30, 23), 14, 52, 44],
    [at(0, 2, 10), 7, 23, 18],
    [at(0, 48, 0), 18, 66, 54],
    [at(2, 20, 40), 11, 31, 27],
    [at(3, 55, 5), 6, 12, 10],
    [at(5, 12, 50), 16, 40, 35],
  ];
  let stuckAt = 0;
  periods.forEach(([start, minutes, stripe, shopify], i) => {
    const result = addOutage(n, rand, {
      id: `o${i + 1}`,
      appId: "orders",
      start,
      end: start + minutes * MIN + 9_000,
      reply: i % 2 === 0 ? "502 Bad Gateway" : "connection refused",
      counts: { Stripe: stripe, Shopify: shopify },
      customers: 20,
      stuckRefunds: i === 5 ? 3 : 0,
    });
    stuckAt = Math.max(stuckAt, result.stuckAt);
  });
  addMerges(n, rand, [
    { at: at(11, 0, 0, 22), title: "year-end sale prices", author: "kavya-r", repo: SHOP_REPO },
    { at: at(15, 10, 0, 22), title: "retry stock lookups", author: "meera-k", repo: ORDERS_REPO },
  ]);
  addBackground(n, rand, 240);
  const long = n.events.find((e) => e.outageId === "o6" && e.customer);
  if (long?.customer) {
    long.customer = {
      name: "Lakshmi Venkataraman-Subramaniam",
      email: "lakshmi.venkataraman-subramaniam.purchasing+festive-orders-2026@procurement.example.com",
    };
  }
  const waiting = n.events.filter((e) => e.deliveries.some((d) => d.appId === "inventory" && d.state === "held"));
  n.messages.push(
    {
      at: stuckAt,
      label: "Action needed",
      subject: "1 event to Orders app is stuck",
      body: "1 event to Orders app failed 5 times and we stopped trying. More events may get stuck after this one. We will not message you about them again for 24 hours. See the current list here.",
      emailed: true,
    },
    {
      at: at(8, 40),
      label: "Action needed",
      subject: `You paused ${inventory.name} and it is still paused`,
      body: `You paused ${inventory.name} at 07:40 and it is still paused. ${waiting.filter((e) => e.receivedAt < at(8, 40)).length} events are waiting. Press Resume to send them.`,
      emailed: true,
    },
  );
  return finish(n);
}

export function buildNight(key: ScenarioKey): Night {
  if (key === "recovered") return lastNight("recovered", 0);
  if (key === "stuck") return lastNight("stuck", 2);
  if (key === "failing") return failingNow();
  if (key === "normal") return normalDay();
  if (key === "messy") return messyNight();
  return { key: "empty", now: NOW, apps: [], merges: [], outages: [], events: [], messages: [] };
}

// ---------- reading the night ----------

export const appOf = (n: Night, id: string) => n.apps.find((a) => a.id === id);
export const deliveryTo = (ev: Ev, appId: string) => ev.deliveries.find((d) => d.appId === appId);
export const repos = (n: Night) => [...new Set(n.merges.map((m) => m.repo))];

export function outageStats(n: Night, o: Outage) {
  const events = n.events.filter((e) => e.outageId === o.id);
  const count: Record<DeliveryState, number> = { delivered: 0, retrying: 0, held: 0, stuck: 0 };
  const bySender = new Map<SenderName, number>();
  const emails = new Set<string>();
  let noEmail = 0;
  for (const e of events) {
    const d = deliveryTo(e, o.appId);
    if (d) count[d.state]++;
    bySender.set(e.sender, (bySender.get(e.sender) ?? 0) + 1);
    if (e.sender === "GitHub") continue;
    if (e.customer) emails.add(e.customer.email);
    else noEmail++;
  }
  return { events, waited: events.length, ...count, bySender, customers: emails.size, noEmail };
}

export function sendersPhrase(bySender: Map<SenderName, number>) {
  return SENDERS.filter((s) => bySender.has(s))
    .map((s) => `${bySender.get(s)} from ${s}`)
    .join(", ");
}

export function customersPhrase(waited: number, customers: number, noEmail: number, tense: "waited" | "are waiting" = "waited") {
  const head = `${waited} event${waited === 1 ? "" : "s"} ${waited === 1 && tense === "are waiting" ? "is waiting" : tense}.`;
  if (customers === 0) return head;
  if (noEmail === 0) return `${head} They belong to ${customers} customer${customers === 1 ? "" : "s"}.`;
  return `${head} They belong to at least ${customers} customers. ${noEmail} event${noEmail === 1 ? " has" : "s have"} no email, so we can't tell whose they are.`;
}

export type CodeLine =
  | { kind: "unlinked" }
  | { kind: "none" }
  | { kind: "related" | "last"; text: string; earlier: string[] };

export function codeLine(n: Night, o: Outage): CodeLine {
  const app = appOf(n, o.appId);
  if (!app?.repo) return { kind: "unlinked" };
  const found = n.merges
    .filter((m) => m.repo === app.repo && m.at < o.start && m.at >= o.start - DAY)
    .sort((a, b) => b.at - a.at)
    .slice(0, 3);
  const [newest, ...rest] = found;
  if (!newest) return { kind: "none" };
  const earlier = rest.map((m) => `'${m.title}' by ${m.author}, ${span(o.start - m.at)} before.`);
  const gap = span(o.start - newest.at);
  if (o.start - newest.at <= 30 * MIN) {
    return { kind: "related", text: `Code merged ${gap} before this started: '${newest.title}' by ${newest.author}. It may be related.`, earlier };
  }
  return { kind: "last", text: `Last code merged: ${gap} before this started.`, earlier };
}

export function emailLine(n: Night, o: Outage) {
  const app = appOf(n, o.appId);
  if (!app) return "";
  const due = o.pausedAt + app.waitMinutes * MIN;
  if (o.end !== undefined) {
    return o.end < due
      ? `No email was sent about it, because it ended before your ${app.waitMinutes} minutes were up.`
      : `We emailed you at ${hm(due)}, and again when it was working.`;
  }
  if (n.now >= due) return `Failing since ${when(o.start, n.now)}. We emailed you at ${hm(due)}. We try again every 5 minutes.`;
  return `Failing since ${when(o.start, n.now)}. We try again every minute. If it is still failing at ${hm(due)}, we will email you.`;
}

export function overview(n: Night) {
  const stuck = n.events.flatMap((ev) => ev.deliveries.filter((d) => d.state === "stuck").map((d) => ({ ev, appId: d.appId })));
  const stuckByApp = n.apps
    .map((app) => ({ app, events: stuck.filter((s) => s.appId === app.id).map((s) => s.ev) }))
    .filter((g) => g.events.length > 0);
  const paused = n.apps
    .filter((a) => a.pausedByYouAt !== undefined)
    .map((app) => ({
      app,
      waiting: n.events.filter((e) => deliveryTo(e, app.id)?.state === "held").length,
    }));
  const failing = n.outages.filter((o) => o.end === undefined);
  const handled = n.apps
    .map((app) => ({ app, outages: n.outages.filter((o) => o.appId === app.id && o.end !== undefined) }))
    .filter((g) => g.outages.length > 0);
  return { stuckByApp, paused, failing, handled, needs: stuckByApp.length + paused.length };
}

export function storyStats(n: Night, outages: Outage[]) {
  const all = outages.map((o) => outageStats(n, o));
  const sum = (f: (s: (typeof all)[number]) => number) => all.reduce((total, s) => total + f(s), 0);
  const emails = new Set(all.flatMap((s) => s.events.flatMap((e) => (e.customer ? [e.customer.email] : []))));
  return {
    waited: sum((s) => s.waited),
    delivered: sum((s) => s.delivered),
    stuck: sum((s) => s.stuck),
    held: sum((s) => s.held + s.retrying),
    customers: emails.size,
    downFor: outages.reduce((total, o) => total + ((o.end ?? n.now) - o.start), 0),
  };
}

export function lastEventFrom(n: Night, sender: SenderName) {
  return n.events.find((e) => e.sender === sender)?.receivedAt;
}

export function appStatus(n: Night, app: App) {
  const open = n.outages.find((o) => o.appId === app.id && o.end === undefined);
  if (app.pausedByYouAt !== undefined) return { tone: "paused" as const, text: `Paused by you since ${when(app.pausedByYouAt, n.now)}` };
  if (open) return { tone: "failing" as const, text: `Failing since ${when(open.start, n.now)}` };
  const last = n.outages.filter((o) => o.appId === app.id && o.end !== undefined).sort((a, b) => (b.end ?? 0) - (a.end ?? 0))[0];
  if (last?.end !== undefined) return { tone: "ok" as const, text: `Working since ${when(last.end, n.now)}` };
  return { tone: "ok" as const, text: "Working. No failed delivery in the last 24 hours" };
}

export type EventFilter = { q?: string; state?: string; appId?: string; sender?: string; outageId?: string };

export function worst(ev: Ev, appId?: string): DeliveryState {
  const states = ev.deliveries.filter((d) => !appId || d.appId === appId).map((d) => d.state);
  if (states.includes("stuck")) return "stuck";
  if (states.includes("held")) return "held";
  if (states.includes("retrying")) return "retrying";
  return "delivered";
}

export function filterEvents(n: Night, f: EventFilter) {
  const q = f.q?.trim().toLowerCase();
  return n.events.filter((e) => {
    if (f.outageId && e.outageId !== f.outageId) return false;
    if (f.appId && !deliveryTo(e, f.appId)) return false;
    if (f.sender && e.sender !== f.sender) return false;
    if (f.state && f.state !== "all") {
      const w = worst(e, f.appId);
      if (f.state === "waiting" ? w !== "held" && w !== "retrying" : w !== f.state) return false;
    }
    if (!q) return true;
    return [e.id, e.senderId, e.title, e.type, e.order ? `#${e.order}` : "", e.customer?.email ?? "", e.customer?.name ?? ""]
      .join(" ")
      .toLowerCase()
      .includes(q);
  });
}

export function deliverySummary(n: Night, ev: Ev) {
  return ev.deliveries.map((d) => ({ app: appOf(n, d.appId), state: d.state }));
}

// ---------- what arrived ----------

export function headersOf(ev: Ev): [string, string][] {
  if (ev.sender === "Stripe") {
    return [
      ["content-type", "application/json; charset=utf-8"],
      ["user-agent", "Stripe/1.0 (+https://stripe.com/docs/webhooks)"],
      ["stripe-signature", `t=${Math.floor(ev.receivedAt / 1000)},v1=5257a869e7ecebeda32affa62cdca3fa51cad7e77a0e56ff536d0ce8e108d8bd,v0=6ffbb59b2300aae63f272406069a9788598b792a944a07aba816edb039989a39`],
    ];
  }
  if (ev.sender === "Shopify") {
    return [
      ["content-type", "application/json"],
      ["x-shopify-topic", ev.type],
      ["x-shopify-shop-domain", "mithai-box.myshopify.com"],
      ["x-shopify-webhook-id", ev.senderId],
      ["x-shopify-hmac-sha256", "XWmrwMey6OsLMeiZKwP4FppHH3cmAiiJJAweH5Jo4bM="],
    ];
  }
  return [
    ["content-type", "application/json"],
    ["user-agent", "GitHub-Hookshot/7a1b2c3"],
    ["x-github-event", ev.type],
    ["x-github-delivery", ev.senderId],
    ["x-hub-signature-256", "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17"],
  ];
}

export function payloadOf(ev: Ev): unknown {
  const created = Math.floor(ev.receivedAt / 1000) - 2;
  if (ev.sender === "Stripe") {
    const object = ev.type.split(".")[0] ?? "payment_intent";
    return {
      id: ev.senderId,
      object: "event",
      type: ev.type,
      created,
      livemode: false,
      data: {
        object: {
          id: `${object === "refund" ? "re" : object === "checkout" ? "cs" : "pi"}_${ev.senderId.slice(5, 29)}`,
          object,
          amount: (ev.amount ?? 0) * 100,
          currency: "inr",
          status: "succeeded",
          customer: ev.customer ? `cus_${ev.senderId.slice(8, 22)}` : null,
          receipt_email: ev.customer?.email ?? null,
          metadata: { order_number: ev.order },
        },
      },
    };
  }
  if (ev.sender === "Shopify") {
    const items = Array.from({ length: ev.big ? 40 : 2 }, (_, i) => ({
      id: 9_100_000 + i,
      title: ["Kaju katli, 500 g", "Motichoor laddu, box of 12", "Mysore pak, 250 g", "Gift hamper, large", "Soan papdi, 400 g"][i % 5],
      quantity: 1 + (i % 3),
      price: `${150 + (i % 7) * 85}.00`,
      sku: `MB-${1000 + i * 7}`,
      fulfillment_status: null,
    }));
    return {
      id: 5_550_000 + Number(ev.order ?? 0),
      order_number: Number(ev.order ?? 0),
      email: ev.customer?.email ?? null,
      created_at: new Date(ev.receivedAt - 2_000).toISOString(),
      currency: "INR",
      total_price: `${ev.amount ?? 0}.00`,
      financial_status: ev.type === "orders/cancelled" ? "voided" : "paid",
      customer: ev.customer ? { first_name: ev.customer.name.split(" ")[0], last_name: ev.customer.name.split(" ")[1], email: ev.customer.email } : null,
      note: ev.big
        ? "Corporate order for the year-end party. Please pack every box separately, add the printed greeting card to each one, and deliver to the reception desk before 10 in the morning. " +
          "giftwrap_token=" + "9f8a7b6c5d4e3f2a1b0c".repeat(18)
        : null,
      line_items: items,
      shipping_address: { city: "Hyderabad", province: "Telangana", zip: "500081", country: "India" },
    };
  }
  return {
    ref: ev.git?.ref,
    repository: { full_name: ev.git?.repo, default_branch: "main" },
    pusher: { name: ev.git?.author },
    head_commit: {
      id: "3f6c1b2a9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a",
      message: ev.git?.message,
      timestamp: new Date(ev.receivedAt - 2_000).toISOString(),
      author: { username: ev.git?.author },
    },
  };
}

// ---------- changes the buttons make ----------

function mapDelivery(n: Night, appId: string, test: (ev: Ev, d: Delivery) => boolean, change: (d: Delivery, ev: Ev) => Delivery): Night {
  return {
    ...n,
    events: n.events.map((ev) => {
      const d = deliveryTo(ev, appId);
      if (!d || !test(ev, d)) return ev;
      return { ...ev, deliveries: ev.deliveries.map((x) => (x === d ? change(d, ev) : x)) };
    }),
  };
}

export function resend(n: Night, ids: string[], appId: string): Night {
  const app = appOf(n, appId);
  const blocked = app?.pausedByYouAt !== undefined || n.outages.some((o) => o.appId === appId && o.end === undefined);
  return mapDelivery(
    n,
    appId,
    (ev) => ids.includes(ev.id),
    (d) => ({
      ...d,
      state: blocked ? "held" : "retrying",
      lines: [
        ...d.lines,
        { at: n.now, label: blocked ? `Re-sent by you. Held, because ${app?.name ?? "the app"} is not being sent to right now.` : "Re-sent by you" },
      ],
    }),
  );
}

export function land(n: Night, ids: string[], appId: string): Night {
  return mapDelivery(
    n,
    appId,
    (ev, d) => ids.includes(ev.id) && d.state === "retrying",
    (d) => ({ ...d, state: "delivered", lines: [...d.lines, { at: n.now + 1_000, label: "First try", ok: true, reply: "200 OK", ms: 190 }] }),
  );
}

export function tryNow(n: Night, appId: string): Night {
  return {
    ...n,
    outages: n.outages.map((o) =>
      o.appId === appId && o.end === undefined
        ? { ...o, steps: [...o.steps, { at: n.now, text: `You pressed Try now. The app replied: ${o.lastReply}. Still failing.` }] }
        : o,
    ),
  };
}

export function comeBack(n: Night, appId: string): Night {
  const open = n.outages.filter((o) => o.appId === appId && o.end === undefined).map((o) => o.id);
  const next = mapDelivery(
    n,
    appId,
    (ev, d) => d.state === "held" && ev.outageId !== undefined && open.includes(ev.outageId),
    (d) => ({
      ...d,
      state: "delivered",
      lines: [...d.lines, { at: n.now, label: "Sent when the app answered again", ok: true, reply: "200 OK", ms: 210 }],
    }),
  );
  return {
    ...next,
    outages: next.outages.map((o) => {
      if (!open.includes(o.id)) return o;
      const waited = next.events.filter((e) => e.outageId === o.id).length;
      return {
        ...o,
        end: n.now,
        steps: [
          ...o.steps,
          { at: n.now, text: `A test got through: 200 OK. We started sending the ${waited} waiting events.` },
          { at: n.now + 4_000, text: `All ${waited} waiting events delivered.` },
        ],
      };
    }),
  };
}

export function setPaused(n: Night, appId: string, paused: boolean): Night {
  const apps = n.apps.map((a) => (a.id === appId ? { ...a, pausedByYouAt: paused ? n.now : undefined } : a));
  if (paused) return { ...n, apps };
  const failing = n.outages.some((o) => o.appId === appId && o.end === undefined);
  if (failing) return { ...n, apps };
  return mapDelivery(
    { ...n, apps },
    appId,
    (_, d) => d.state === "held",
    (d) => ({
      ...d,
      state: "delivered",
      lines: [...d.lines, { at: n.now, label: "Sent after you pressed Resume", ok: true, reply: "200 OK", ms: 175 }],
    }),
  );
}

export function patchApp(n: Night, appId: string, patch: Partial<Pick<App, "repo" | "waitMinutes">>): Night {
  return { ...n, apps: n.apps.map((a) => (a.id === appId ? { ...a, ...patch } : a)) };
}
