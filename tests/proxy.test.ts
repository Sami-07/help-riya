import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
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

vi.stubEnv("CLERK_API_URL", clerk.url);
vi.stubEnv("CLERK_SECRET_KEY", "sk_test_played");
vi.stubEnv("NEXT_PUBLIC_CLERK_TELEMETRY_DISABLED", "1");
vi.stubEnv("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", `pk_test_${btoa(`${CLERK}$`)}`);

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

const FULL_LOAD = {
  Accept: "text/html,*/*;q=0.8",
  "Sec-Fetch-Dest": "document",
};
const REFRESH = { Accept: "*/*", "Sec-Fetch-Dest": "empty" };
const CLICK = { ...REFRESH, "Next-Url": "/" };
/** What the sign-in form asks for when the browser still has a login. */
const SENT_ON = {
  ...REFRESH,
  "Next-Url": "/sign-in",
  Referer: `${SITE}/sign-in?redirect_url=${encodeURIComponent(`${SITE}/events`)}`,
};

async function ask(
  path: string,
  headers: Record<string, string>,
  cookie: string,
) {
  const url = SITE + path;
  const response = await proxy(
    new NextRequest(url, { headers: { ...headers, Cookie: cookie } }),
    {},
  );
  const location = response.headers.get("location");
  return {
    status: response.status,
    // Clerk hands a request on to its own address, together with what it knows of the login.
    isLetThrough: response.headers.get("x-middleware-rewrite") === url,
    goesTo: location === null ? null : new URL(location),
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
const LEADS_TO_A_FULL_LOAD = { status: 401, isLetThrough: false, goesTo: null };

test.each([
  ["a click", "an expired token", CLICK, EXPIRED],
  ["the 5-second refresh", "an expired token", REFRESH, EXPIRED],
  ["a click", "half of its cookies", CLICK, BETWEEN_COOKIES],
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

const toSignIn = async (headers: Record<string, string>, cookie: string) => {
  const { status, goesTo } = await ask("/events", headers, cookie);
  return { status, goesTo: goesTo?.pathname };
};
const SIGN_IN = { status: 307, goesTo: "/sign-in" };

test.each([
  ["a visitor", SIGNED_OUT],
  ["a forged login", FORGED],
])("a click of %s goes to sign-in at once", async (_, cookieOf) => {
  expect(await toSignIn(CLICK, cookieOf())).toEqual(SIGN_IN);
});

// The sign-in form sends a login that the browser still has back to the dashboard. A full load there would lead to sign-in again, without end.
test("a login that cannot be checked while Clerk is down stays on the sign-in page", async () => {
  isClerkDown = true;
  try {
    const cookie = UNKNOWN_KEY();
    expect(await toSignIn(CLICK, cookie)).toEqual(SIGN_IN);
    expect(await toSignIn(FULL_LOAD, cookie)).toEqual(SIGN_IN);
    expect(await toSignIn(SENT_ON, cookie)).toEqual(SIGN_IN);
  } finally {
    isClerkDown = false;
  }
  // Clerk asks for its keys several times, with waits, before it gives up.
}, 40_000);

test.each([
  ["signed with an unknown key", UNKNOWN_KEY],
  ["that is still expired after it was renewed", EXPIRED],
])("a login %s stays on the sign-in page", async (_, cookieOf) => {
  const cookie = cookieOf();
  // Clerk counts in this cookie how often it tried to renew the token, and gives up after 3.
  expect(
    await toSignIn(FULL_LOAD, `${cookie}; __clerk_redirect_count=3`),
  ).toEqual(SIGN_IN);
  expect(await toSignIn(SENT_ON, cookie)).toEqual(SIGN_IN);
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
      expect((await ask(page, headers, cookie)).isLetThrough).toBe(false);
  }
});

test.each(["/sign-in", "/sign-up"])("%s is open to a visitor", async (page) => {
  for (const headers of [FULL_LOAD, CLICK])
    expect((await ask(page, headers, SIGNED_OUT())).isLetThrough).toBe(true);
});
