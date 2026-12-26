import type { MessageKind } from "database/client";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import {
  failingWords,
  pausedByOwnerWords,
  stillFailingWords,
  stoppedTryingWords,
  stuckEventsWords,
  workingAgainWords,
} from "worker/words";
import { eventsHref } from "../dashboard/lib/events-address.ts";
import { PLAYED_API_KEY, playResend } from "./play-resend.ts";

const APP_ID = "01a2ac0e-1f63-7358-9d27-538839680353";
const LINK = `https://catchup.test/apps/${APP_ID}`;
const STUCK_LINK = `https://catchup.test${eventsHref({ state: "stuck", app: APP_ID })}`;

let resend: Awaited<ReturnType<typeof playResend>>;
let askResend: typeof import("worker/resend").askResend;
beforeAll(async () => {
  resend = await playResend();
  vi.stubEnv("RESEND_BASE_URL", resend.url);
  vi.stubEnv("RESEND_API_KEY", PLAYED_API_KEY);
  vi.stubEnv("DASHBOARD_URL", "https://catchup.test");
  // It reads its settings as it loads.
  ({ askResend } = await import("worker/resend"));
});
afterAll(() => resend.close());

type Words = { subject: string; paragraphs: string[] };
let messages = 0;

/** The email that Resend gets for a message with these words. */
async function send(
  kind: MessageKind,
  { subject, paragraphs }: Words,
  app = "Orders app",
) {
  messages += 1;
  const id = `${APP_ID}:${kind}:${String(messages)}`;
  const accountId = "01a2ac0e-1f63-7358-9d27-538839680354";
  const now = new Date();
  const answer = await askResend({
    id,
    kind,
    subject,
    body: [...paragraphs, `Open ${app} in Catchup`].join("\n\n"),
    accountId,
    account: {
      id: accountId,
      clerkUserId: "user_1",
      email: "riya@shop.in",
      timeZone: "Asia/Kolkata",
      hasRealInbox: true,
    },
    appId: APP_ID,
    outageId: null,
    createdAt: now,
    askedAt: now,
    outcome: null,
    resendId: null,
    refusal: null,
  });
  expect(answer).toMatchObject({ outcome: "emailed" });
  const sent = resend.sent.get(id);
  if (!sent) throw new Error("Resend got no email");
  return sent.email;
}

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#x27;": "'",
};

/** What a reader sees of the HTML, in reading order. */
const visible = (html: string) =>
  html
    .replace(/<head>.*?<\/head>/s, "")
    .replace(/<div style="display:none.*?<\/div>\s*<\/div>/s, "")
    .replaceAll(/<!--.*?-->/gs, "")
    .replaceAll(/<[^>]+>/g, " ")
    .replaceAll(/&[^;]+;/g, (entity) => ENTITIES[entity] ?? entity)
    .replaceAll(/\s+/g, " ")
    .trim();

/** A list that stands in a table has no commas and no full stop. */
const withoutStops = (text: string) =>
  text.replaceAll(/[.,](?=\s|$)/g, "").replaceAll(/\s+/g, " ");

const tagsOf = (html: string) => html.match(/<[^>]*>/g) ?? [];

/** The small grey lines, without the one at the foot. */
const labelsOf = (html: string) =>
  [...html.matchAll(/<p class="muted"[^>]*>(.*?)<\/p>/gs)]
    .map(([, label]) => visible(String(label)))
    .slice(0, -1);

const rowsOf = (html: string) =>
  [...html.matchAll(/<tr[^>]*><td[^>]*>(\d+)<\/td><td[^>]*>(.*?)<\/td><\/tr>/g)]
    .map(([, count, from]) => `${String(count)} ${String(from)}`)
    .map((row) => visible(row));

const linksOf = (html: string) =>
  [...html.matchAll(/<a [^>]*href="([^"]*)".*?<\/a>/gs)].map(
    ([link, href = ""]) => [visible(link), visible(href)],
  );

const at = (time: string) => new Date(`2026-12-25T${time}:00+05:30`);
const facts = {
  app: "Orders app",
  timeZone: "Asia/Kolkata",
  hasRealInbox: true,
  now: at("12:45"),
};
const waiting = (stripe: number, shopify: number, github: number) => [
  ...Array<string>(stripe).fill("Stripe"),
  ...Array<string>(shopify).fill("Shopify"),
  ...Array<string>(github).fill("GitHub"),
];
const TOO_SLOW = {
  replyCode: null,
  reason: "no answer within 10 seconds",
  replyText: null,
};
const BROKEN = {
  replyCode: 500,
  reason: null,
  replyText: "Something broke.",
};
const RATE_LIMITED = {
  replyCode: 429,
  reason: null,
  replyText: "Slow down.",
};
const failing = {
  ...facts,
  since: at("12:15"),
  waiting: waiting(6, 5, 3),
  lastReply: TOO_SLOW,
  secondsBetweenChecks: 300,
  asked: null,
  stillTried: ["Stripe", "Shopify", "GitHub"],
  stopped: [],
  onlyFrom: [],
  tookSome: false,
  codeLine: "",
  joinedLater: false,
};

test.each<{
  kind: MessageKind;
  words: Words;
  label: string;
  heading: string;
  labels: string[];
  rows: string[];
  text: string;
}>([
  {
    kind: "failing",
    words: failingWords(failing),
    label: "Action needed",
    heading: "Orders app is failing. 14 events are waiting",
    labels: ["Last reply from the app:"],
    rows: ["6 from Stripe", "5 from Shopify", "3 from GitHub"],
    text: `Orders app has failed every delivery since 12:15, for 30 minutes now.

14 events are waiting: 6 from Stripe, 5 from Shopify, 3 from GitHub.
Last reply from the app: no answer within 10 seconds.

We are still trying every 5 minutes. When the app answers, we will send everything that is waiting. You do not need to re-send anything.

We will email you when it is working again.

Open Orders app in Catchup`,
  },
  {
    kind: "still_failing",
    words: stillFailingWords({
      ...failing,
      since: new Date("2026-12-24T12:15:00+05:30"),
      waiting: waiting(9, 7, 4),
      lastReply: BROKEN,
    }),
    label: "Action needed",
    heading: "Orders app is still failing",
    labels: ["That is", "Last reply from the app:"],
    rows: ["9 from Stripe", "7 from Shopify", "4 from GitHub"],
    text: `Orders app is still failing, since Thursday 12:15. 20 events are waiting.

That is 9 from Stripe, 7 from Shopify, 4 from GitHub.
Last reply from the app: 500 Internal Server Error, Something broke.

We are still trying every 5 minutes. When the app answers, we will send everything that is waiting. You do not need to re-send anything.

We will email you when it is working again.

Open Orders app in Catchup`,
  },
  {
    kind: "failing",
    words: failingWords({
      ...failing,
      waiting: waiting(6, 0, 0),
      lastReply: RATE_LIMITED,
      asked: "The app asked us to wait. We try again at 13:05.",
      onlyFrom: ["Stripe"],
    }),
    label: "Action needed",
    heading: "Orders app is rate limited. 6 events are waiting",
    labels: ["Last reply from the app:"],
    rows: ["6 from Stripe"],
    text: `Orders app has been rate limited since 12:15, for 30 minutes now. It has failed every delivery from Stripe.

6 events are waiting: 6 from Stripe.
Last reply from the app: 429 Too Many Requests, Slow down.

The app asked us to wait. We try again at 13:05. When the app answers, we will send everything that is waiting. You do not need to re-send anything.

We will email you when it is working again.

Open Orders app in Catchup`,
  },
  {
    kind: "still_failing",
    words: stillFailingWords({
      ...failing,
      since: new Date("2026-12-24T12:15:00+05:30"),
      waiting: waiting(9, 7, 0),
      lastReply: RATE_LIMITED,
      asked: "The app asked us to wait. We try Stripe again at 13:05.",
      stillTried: ["Stripe"],
      stopped: ["Shopify"],
    }),
    label: "Action needed",
    heading: "Orders app is still rate limited",
    labels: ["That is", "Last reply from the app:"],
    rows: ["9 from Stripe", "7 from Shopify"],
    text: `Orders app is still rate limited, since Thursday 12:15. 16 events are waiting.

That is 9 from Stripe, 7 from Shopify.
Last reply from the app: 429 Too Many Requests, Slow down.

The app asked us to wait. We try Stripe again at 13:05. When the app answers, we will send everything that is waiting from Stripe. You do not need to re-send anything.

We have stopped trying Shopify. Its events are saved. Press Send all when the app is fixed.

We will email you when it is working again.

Open Orders app in Catchup`,
  },
  {
    kind: "stopped_trying",
    words: stoppedTryingWords({
      ...failing,
      since: new Date("2026-12-22T12:45:00+05:30"),
      waiting: waiting(12, 8, 6),
      lastReply: BROKEN,
    }),
    label: "Action needed",
    heading: "Orders app has failed for 3 days and we have stopped trying",
    labels: ["That is", "Last reply from the app:"],
    rows: ["12 from Stripe", "8 from Shopify", "6 from GitHub"],
    text: `Orders app has failed for 3 days and we have stopped trying. 26 events are saved. Press Send all when the app is fixed.

That is 12 from Stripe, 8 from Shopify, 6 from GitHub.
Last reply from the app: 500 Internal Server Error, Something broke.

New events are still saved. When you press Send all, we will send everything that is saved.

Open Orders app in Catchup`,
  },
  {
    kind: "working_again",
    words: workingAgainWords({
      ...facts,
      since: at("12:45"),
      waited: 14,
      delivered: 14,
      stuck: 0,
      waiting: 0,
      notSent: 0,
    }),
    label: "Resolved",
    heading: "Orders app is working again. All 14 events delivered",
    labels: [],
    rows: [],
    text: `Orders app is working again since 12:45. All 14 waiting events were delivered. Nothing needs you.

Open Orders app in Catchup`,
  },
  {
    kind: "stuck_events",
    words: stuckEventsWords({
      ...facts,
      stuck: 1,
      isFirst: true,
      lastReply: { replyCode: 422, reason: null, replyText: "No such order." },
    }),
    label: "Action needed",
    heading: "1 event to Orders app is stuck",
    labels: ["Last reply from the app:"],
    rows: [],
    text: `1 event to Orders app failed 5 times and we stopped trying. More events may get stuck after this one. We will not message you about them again for 24 hours. See the current list here: ${STUCK_LINK}

Last reply from the app: 422 Unprocessable Entity, No such order.

The event is saved. Re-send it in Catchup when the app is ready.

Open Orders app in Catchup`,
  },
  {
    kind: "paused_by_owner",
    words: pausedByOwnerWords({
      ...facts,
      pausedAt: at("11:46"),
      waiting: waiting(4, 2, 1),
    }),
    label: "Action needed",
    heading: "You paused Orders app and it is still paused",
    labels: ["That is"],
    rows: ["4 from Stripe", "2 from Shopify", "1 from GitHub"],
    text: `You paused Orders app at 11:46 and it is still paused. 7 events are waiting. Press Resume to send them.

That is 4 from Stripe, 2 from Shopify, 1 from GitHub.
New events are saved, and we send nothing to Orders app until you press Resume.

Open Orders app in Catchup`,
  },
])(
  'the "$kind" email says in its HTML all that its text says',
  async ({ kind, words, label, heading, labels, rows, text }) => {
    const email = await send(kind, words);
    expect(email.subject).toBe(`[${label}] ${heading}`);
    expect(email.text).toBe(`${text}: ${LINK}`);
    expect(withoutStops(visible(email.html))).toBe(
      withoutStops(
        `Catchup ● ${label} ${heading} ${text.replaceAll(`: ${STUCK_LINK}`, ".")} You get this email because this app is in your Catchup account.`,
      ),
    );
    expect(labelsOf(email.html)).toEqual(labels);
    expect(rowsOf(email.html)).toEqual(rows);
    expect(linksOf(email.html)).toEqual([
      ...(kind === "stuck_events"
        ? [["See the current list here", STUCK_LINK]]
        : []),
      ["Open Orders app in Catchup", LINK],
    ]);
  },
);

test.each([
  [7, 24],
  [14, 24],
  [100, 27],
  [12_345, 45],
  [1_234_567, 63],
])(
  "with a longest count of %i every count has %i pixels and stays on one line",
  async (count, width) => {
    const { html } = await send(
      "failing",
      failingWords({ ...failing, waiting: waiting(count, 5, 0) }),
    );
    const cells = [...html.matchAll(/<td[^>]*>(\d+)<\/td>/g)];
    expect(cells.map(([, text]) => text)).toEqual([String(count), "5"]);
    for (const [cell] of cells) {
      expect(cell).toContain(` width="${String(width)}"`);
      expect(cell).not.toMatch(/[;"]width:/);
      expect(cell).toContain("white-space:nowrap");
      expect(cell).not.toContain("word-break:break-word");
    }
  },
);

test("every colour in an email has another one for dark mode", async () => {
  const { html } = await send("failing", failingWords(failing));
  const [, dark = ""] =
    /@media \(prefers-color-scheme: dark\) \{(.*?)<\/style>/s.exec(html) ?? [];
  const named = new Set(
    [...dark.matchAll(/\.([a-z]+) \{/g)].map(([, name]) => name),
  );
  const coloured = tagsOf(html).filter((tag) =>
    /[";](background-)?color:|border[a-z-]*:1px/.test(tag),
  );
  expect(coloured.length).toBeGreaterThan(10);
  for (const tag of coloured) {
    const [, names = ""] = /class="([^"]*)"/.exec(tag) ?? [];
    expect(
      names.split(" ").some((name) => named.has(name)),
      tag,
    ).toBe(true);
  }
});

test("a name and a reply from outside cannot add markup to an email", async () => {
  const mail = (app: string, sender: string, replyText: string) =>
    send(
      "failing",
      failingWords({
        ...failing,
        app,
        waiting: [sender, sender],
        lastReply: { ...BROKEN, replyText },
      }),
      app,
    );
  const app = `</td><script>alert("1")</script> & Sons'`;
  const sender = `<img src=x onerror="alert(1)">`;
  const reply = `Oops </p><a href="https://bad.test">Sign in</a> &amp; <!-- `;
  const hostile = await mail(app, sender, reply);
  const harmless = await mail("Orders app", "Stripe", "Something broke");
  expect(tagsOf(hostile.html)).toEqual(tagsOf(harmless.html));
  const seen = visible(hostile.html);
  expect(seen).toContain(`${app} has failed every delivery since 12:15`);
  expect(seen).toContain(`2 from ${sender}`);
  expect(seen).toContain(`500 Internal Server Error, ${reply.trim()}.`);
  expect(seen).toContain(`Open ${app} in Catchup`);
});

test("a paragraph that only some messages have is in the HTML too", async () => {
  const { subject, paragraphs } = workingAgainWords({
    ...facts,
    since: at("12:45"),
    waited: 31,
    delivered: 28,
    stuck: 2,
    waiting: 0,
    notSent: 1,
  });
  const last =
    "This is the last email today. Further messages are in the product.";
  const { html } = await send("working_again", {
    subject,
    paragraphs: [...paragraphs, last],
  });
  expect(linksOf(html)).toEqual([["Open Orders app in Catchup", LINK]]);
  for (const text of [
    "Orders app is working again. 28 delivered, 2 are stuck, 1 was not sent",
    "Orders app is working again since 12:45. 28 delivered, 2 are stuck, 1 was not sent.",
    "Each stuck event failed 5 times and we stopped trying. Re-send them in Catchup when the app is ready.",
    "The events that were not sent came from a sender you turned off for this app.",
    last,
  ])
    expect(visible(html)).toContain(text);
});

test("two emails with the same subject carry their own ID, so that Gmail keeps them apart", async () => {
  const words = stillFailingWords(failing);
  await send("still_failing", words);
  await send("still_failing", words);
  const ids = [...resend.sent].slice(-2).map(([key, { json }]) => {
    expect(JSON.parse(json)).toMatchObject({
      headers: { "X-Entity-Ref-ID": key },
    });
    return key;
  });
  expect(new Set(ids).size).toBe(2);
});

test("an email has the dashboard's fonts, and others where no font can be loaded", async () => {
  const { html } = await send("failing", failingWords(failing));
  for (const name of ["Schibsted Grotesk", "JetBrains Mono"])
    expect(html).toMatch(
      new RegExp(
        `@font-face \\{\\s*font-family: '${name}';[^}]*https://fonts\\.gstatic\\.com/s/[^)]+\\.woff2`,
      ),
    );
  const [, body = ""] = /<\/div><\/div>(.*)<\/body>/s.exec(html) ?? [];
  // The tag that each piece of text stands in.
  const texts = [
    ...body.replaceAll(/<!--.*?-->/gs, "").matchAll(/(<[^>]+>)([^<]+)/g),
  ].filter(([, , text]) => text !== "● " && text?.trim() !== "");
  expect(texts.length).toBeGreaterThan(10);
  for (const [, tag, text] of texts)
    if (!tag?.startsWith("</"))
      expect(tag, text).toMatch(
        /font-family:&#x27;(Schibsted Grotesk&#x27;,.*, Arial, sans-serif|JetBrains Mono&#x27;,.*, monospace)[;"]/,
      );
  expect(html).toMatch(/<td[^>]*JetBrains Mono[^>]*>\d+<\/td>/);
});
