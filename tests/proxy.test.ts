import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { serve } from "receiver/serve";
import { afterAll, expect, test, vi } from "vitest";
import { NextRequest } from "../dashboard/node_modules/next/server.js";

const SITE = "https://catchup.example";
const CLERK = "clerk.example.test";
const KEY_ID = "ins_played";

const newKeys = () => generateKeyPairSync("rsa", { modulusLength: 2048 });
const keys = newKeys();

// Plays the one address of Clerk that its code in the proxy asks here: the public keys that logins are signed with.
let isClerkDown = false;
const clerk = await serve(() =>
  Promise.resolve(
    isClerkDown
      ? Response.json({ errors: [] }, { status: 500 })
      : Response.json({
          keys: [
            {
              ...keys.publicKey.export({ format: "jwk" }),
              kid: KEY_ID,
              alg: "RS256",
              use: "sig",
            },
          ],
        }),
  ),
);
afterAll(() => clerk.close());

const PUBLISHABLE_KEY = `pk_test_${btoa(`${CLERK}$`)}`;
vi.stubEnv("CLERK_API_URL", clerk.url);
vi.stubEnv("CLERK_SECRET_KEY", "sk_test_played");
vi.stubEnv("NEXT_PUBLIC_CLERK_TELEMETRY_DISABLED", "1");
vi.stubEnv("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", PUBLISHABLE_KEY);

// Not a plain import: Clerk reads the settings above when it is loaded.
const { default: proxy } = await vi.importActual<{
  default: (request: Request, event: object) => Promise<Response>;
}>("../dashboard/proxy.ts");

/** The cookies of a browser whose short token was made this many seconds ago. Clerk makes each for 60 seconds. */
function login(secondsAgo: number, { privateKey } = keys, kid = KEY_ID) {
  const madeAt = Math.floor(Date.now() / 1000) - secondsAgo;
  const token = [
    // The kind of token, as Clerk marks the one of a login.
    { alg: "RS256", cat: "cl_B7d4PD111AAA", kid, typ: "JWT" },
    {
      azp: SITE,
      exp: madeAt + 60,
      iat: madeAt,
      iss: `https://${CLERK}`,
      nbf: madeAt - 10,
      sid: `sess_${randomUUID()}`,
      sts: "active",
      sub: `user_${randomUUID()}`,
      v: 2,
    },
  ]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".");
  const signature = sign("sha256", Buffer.from(token), privateKey);
  return `__clerk_db_jwt=dvb_played; __client_uat=${String(madeAt - 3600)}; __session=${token}.${signature.toString("base64url")}`;
}

const SIGNED_IN = () => login(5);
const EXPIRED = () => login(120);
/** Clerk's script in the browser takes this cookie away for a moment when it writes it again, only in development. */
const BETWEEN_COOKIES = () =>
  login(5).replace("__clerk_db_jwt=dvb_played; ", "");
const SIGNED_OUT = () => "__clerk_db_jwt=dvb_played; __client_uat=0";
const FORGED = () => login(5, newKeys());
/** Its key is not among those the proxy has loaded, so the proxy asks Clerk for it. */
const UNKNOWN_KEY = () => login(5, keys, "ins_other");
/** Clerk also writes each cookie under a name that ends in a short code of its public key. */
const EXPIRED_UNDER_LONG_NAMES = () => {
  const code = createHash("sha1")
    .update(PUBLISHABLE_KEY)
    .digest("base64url")
    .slice(0, 8);
  return EXPIRED().replace(/(__\w+)=/g, `$1_${code}=`);
};
const EXPIRED_WITHOUT_ITS_TIME = () =>
  EXPIRED().replace(/__client_uat=\d+/, "__client_uat=0");
const WITHOUT_ITS_TOKEN = () => login(5).replace(/; __session=.+/, "");

const FULL_LOAD = {
  Accept: "text/html,*/*;q=0.8",
  "Sec-Fetch-Dest": "document",
};
const REFRESH = { Accept: "*/*", "Sec-Fetch-Dest": "empty" };
const CLICK = { ...REFRESH, "Next-Url": "/" };
/** What the sign-in form asks for right after signing in, or when the browser still has a login. */
const SENT_ON = {
  ...REFRESH,
  "Next-Url": "/sign-in",
  Referer: `${SITE}/sign-in?redirect_url=${encodeURIComponent(`${SITE}/events`)}`,
};

/** What the sign-in form sends to its own page each time someone signs in. */
const FORM_POST = { ...SENT_ON, "Next-Action": "played" };

async function ask(
  path: string,
  headers: Record<string, string>,
  cookie: string,
) {
  const url = SITE + path;
  const response = await proxy(
    new NextRequest(url, {
      method: "Next-Action" in headers ? "POST" : "GET",
      headers: { ...headers, Cookie: cookie },
    }),
    {},
  );
  const location = response.headers.get("location");
  return {
    status: response.status,
    // Clerk hands a request on to its own address, together with what it knows of the login.
    isLetThrough: response.headers.get("x-middleware-rewrite") === url,
    goesTo: location === null ? null : new URL(location),
    cacheControl: response.headers.get("cache-control"),
    // Next.js adds the time of day at which it ends, beside Max-Age.
    setsCookie:
      response.headers
        .getSetCookie()
        .find((cookie) => cookie.startsWith("full_load="))
        ?.replace(/ Expires=[^;]+;/, "") ?? null,
  };
}

const PAGES = [
  "/",
  "/events?search=evt_1",
  "/messages",
  "/test",
  "/apps/new",
  "/apps/1",
  "/senders/new",
  "/senders/1",
];

// Next.js loads the whole page when the answer to a click or a refresh is an error, and only that can renew a token.
const LEADS_TO_A_FULL_LOAD = {
  status: 401,
  isLetThrough: false,
  goesTo: null,
  cacheControl: "no-store",
  setsCookie: "full_load=asked; Path=/; Max-Age=300; HttpOnly; SameSite=lax",
};

test.each([
  ["a click", "an expired token", CLICK, EXPIRED],
  ["the 5-second refresh", "an expired token", REFRESH, EXPIRED],
  ["a click", "half of its cookies", CLICK, BETWEEN_COOKIES],
  ["the first page", "half of its cookies", SENT_ON, BETWEEN_COOKIES],
  ["the 5-second refresh", "half of its cookies", REFRESH, BETWEEN_COOKIES],
])(
  "%s of a login with %s ends on the same page",
  async (_ask, _login, headers, cookieOf) => {
    const page = "/events?search=evt_1";
    const cookie = cookieOf();
    expect(await ask(page, headers, cookie)).toEqual(LEADS_TO_A_FULL_LOAD);
    const { goesTo } = await ask(page, FULL_LOAD, cookie);
    expect(goesTo?.origin).toBe(`https://${CLERK}`);
    expect(goesTo?.pathname).toBe("/v1/client/handshake");
    expect(goesTo?.searchParams.get("redirect_url")).toBe(SITE + page);
  },
);

/** A browser that keeps the note until it runs out. Each answer takes this many seconds of played time. */
function openBrowser(secondsPerAnswer = 0) {
  let clock = 0;
  let note = { cookie: "", endsAt: 0 };
  return async (
    path: string,
    headers: Record<string, string>,
    login: string,
  ) => {
    const kept = clock < note.endsAt ? note.cookie : "";
    const answer = await ask(path, headers, `${login}; ${kept}`);
    clock += secondsPerAnswer;
    if (answer.setsCookie !== null) {
      const [cookie = ""] = answer.setsCookie.split(";");
      const maxAge = /Max-Age=(\d+)/.exec(answer.setsCookie)?.[1] ?? 0;
      note = { cookie, endsAt: clock + Number(maxAge) };
    }
    return answer;
  };
}

// Clerk's 5 tries at an address that cannot be reached: 10.7 seconds each, and up to 3.75 seconds of waits.
const SLOWEST_ANSWER = 58;

/** Follows a browser that sends its login on from the sign-in page each time it gets there, for at most 5 rounds. */
async function follow(login: string) {
  const seen: string[] = [];
  const load = openBrowser(SLOWEST_ANSWER);
  for (let round = 0; round < 5; round += 1) {
    const { status, goesTo } = await load("/events", SENT_ON, login);
    seen.push(`${String(status)} ${goesTo?.pathname ?? ""}`.trim());
    if (status !== 401) break;
    const fullLoad = await load("/events", FULL_LOAD, login);
    seen.push(`full load ${fullLoad.goesTo?.pathname ?? ""}`);
    await load("/sign-in", FULL_LOAD, login);
  }
  return seen;
}

const ONE_FULL_LOAD = ["401", "full load /sign-in", "307 /sign-in"];
// Clerk counts in this cookie how often it tried to renew the token, and gives up after 3.
const GAVE_UP = "; __clerk_redirect_count=3";

test("a login that cannot be checked while Clerk is down gets one full load, not one after another", async () => {
  isClerkDown = true;
  try {
    expect(await follow(UNKNOWN_KEY())).toEqual(ONE_FULL_LOAD);
  } finally {
    isClerkDown = false;
  }
  // Clerk asks for its keys several times, with waits, before it gives up.
}, 40_000);

test.each([
  ["signed with an unknown key", UNKNOWN_KEY],
  ["that is still expired after it was renewed", EXPIRED],
  ["that is still expired, under Clerk's long names", EXPIRED_UNDER_LONG_NAMES],
  ["that has a token but no time of signing in", EXPIRED_WITHOUT_ITS_TIME],
  ["that has a time of signing in but no token", WITHOUT_ITS_TOKEN],
])(
  "a login %s gets one full load, not one after another",
  async (_, cookieOf) => {
    expect(await follow(cookieOf() + GAVE_UP)).toEqual(ONE_FULL_LOAD);
  },
);

test("what a form posts to a page without a valid login gets Clerk's own answer and leaves no note", async () => {
  for (const cookie of [EXPIRED(), BETWEEN_COOKIES(), SIGNED_OUT()])
    expect(await ask("/events", FORM_POST, cookie)).toEqual({
      status: 401,
      isLetThrough: false,
      goesTo: null,
      cacheControl: null,
      setsCookie: null,
    });
});

test("a click still leads to a full load after its link was only fetched ahead", async () => {
  const cookie = `${EXPIRED()}; full_load=asked`;
  expect(await ask("/events", CLICK, cookie)).toEqual(LEADS_TO_A_FULL_LOAD);
});

test("the sign-in page notes that a full load led there, for 30 seconds", async () => {
  const load = (cookie: string) => ask("/sign-in", FULL_LOAD, cookie);
  expect(await load(`${SIGNED_IN()}; full_load=asked`)).toMatchObject({
    isLetThrough: true,
    setsCookie: "full_load=tried; Path=/; Max-Age=30; HttpOnly; SameSite=lax",
  });
  // Whoever signs in there still gets a full load if it is needed.
  for (const cookie of [
    SIGNED_IN(),
    SIGNED_OUT(),
    `${SIGNED_OUT()}; full_load=asked`,
  ])
    expect(await load(cookie)).toMatchObject({
      isLetThrough: true,
      setsCookie: null,
    });
});

test.each(["/sign-in", "/sign-up"])(
  "what the form posts to %s is not taken for a full load",
  async (page) => {
    for (const login of [SIGNED_IN(), EXPIRED(), SIGNED_OUT()])
      expect(
        await ask(page, FORM_POST, `${login}; full_load=asked`),
      ).toMatchObject({ isLetThrough: true, setsCookie: null });
  },
);

test("signing in again soon after a repaired login still leads to a full load", async () => {
  const load = openBrowser();
  expect((await load("/events", REFRESH, EXPIRED())).status).toBe(401);
  expect((await load("/events", FULL_LOAD, SIGNED_IN())).isLetThrough).toBe(
    true,
  );
  await load("/sign-in", CLICK, SIGNED_OUT());
  await load("/sign-in", FORM_POST, SIGNED_IN());
  expect(await load("/", SENT_ON, BETWEEN_COOKIES())).toEqual(
    LEADS_TO_A_FULL_LOAD,
  );
});

test("signing in again soon after the login ended still leads to a full load", async () => {
  const load = openBrowser();
  expect((await load("/events", REFRESH, EXPIRED())).status).toBe(401);
  const { goesTo } = await load("/events", FULL_LOAD, SIGNED_OUT());
  expect(goesTo?.pathname).toBe("/sign-in");
  await load("/sign-in", FULL_LOAD, SIGNED_OUT());
  await load("/sign-in", FORM_POST, SIGNED_IN());
  expect(await load("/events", SENT_ON, BETWEEN_COOKIES())).toEqual(
    LEADS_TO_A_FULL_LOAD,
  );
});

test("opening the sign-in page with a repaired login still leads to a full load", async () => {
  const load = openBrowser();
  expect((await load("/events", REFRESH, EXPIRED())).status).toBe(401);
  await load("/events", FULL_LOAD, SIGNED_IN());
  await load("/sign-in", FULL_LOAD, SIGNED_IN());
  expect(await load("/", SENT_ON, BETWEEN_COOKIES())).toEqual(
    LEADS_TO_A_FULL_LOAD,
  );
});

test.each(PAGES)("%s sends a visitor to sign-in", async (page) => {
  for (const cookie of [SIGNED_OUT(), FORGED()]) {
    const { goesTo } = await ask(page, FULL_LOAD, cookie);
    expect(goesTo?.origin).toBe(SITE);
    expect(goesTo?.pathname).toBe("/sign-in");
    expect(goesTo?.searchParams.get("redirect_url")).toBe(SITE + page);
  }
});

test.each(PAGES)("%s opens only with a valid token", async (page) => {
  for (const headers of [FULL_LOAD, CLICK, REFRESH]) {
    expect((await ask(page, headers, SIGNED_IN())).isLetThrough).toBe(true);
    for (const cookie of [EXPIRED(), SIGNED_OUT(), FORGED()])
      for (const note of ["", "; full_load=asked", "; full_load=tried"])
        expect((await ask(page, headers, cookie + note)).isLetThrough).toBe(
          false,
        );
  }
});

test.each(["/sign-in", "/sign-up"])("%s is open to a visitor", async (page) => {
  for (const headers of [FULL_LOAD, CLICK])
    expect((await ask(page, headers, SIGNED_OUT())).isLetThrough).toBe(true);
});
