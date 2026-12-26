import { clerkMiddleware } from "@clerk/nextjs/server";
import { type NextRequest, NextResponse } from "next/server";

const OPEN_TO_VISITORS = /^\/sign-(in|up)(\/|$)/;
const FULL_LOAD = "full_load";
// "asked" must outlast a full load while Clerk cannot be reached: 5 tries of about 11 seconds each.
const NOTE_SECONDS = { asked: 300, tried: 30 };

/** Notes how far a full load has come: "asked" for, or "tried" and it led to sign-in. */
function withNote(response: NextResponse, note: keyof typeof NOTE_SECONDS) {
  response.cookies.set(FULL_LOAD, note, {
    httpOnly: true,
    maxAge: NOTE_SECONDS[note],
    path: "/",
    sameSite: "lax",
  });
  return response;
}

/** Accepts every cookie name that Clerk reads a login from and more, which can only make the stop more careful. */
function hasLogin({ cookies }: NextRequest) {
  return cookies
    .getAll()
    .some(
      ({ name, value }) =>
        /^__(session|client_uat)(_|$)/.test(name) && !["", "0"].includes(value),
    );
}

export default clerkMiddleware(
  async (auth, request) => {
    const { method, headers, cookies, nextUrl } = request;
    const note = cookies.get(FULL_LOAD)?.value;
    const isInBackground = headers.get("sec-fetch-dest") === "empty";
    if (OPEN_TO_VISITORS.test(nextUrl.pathname))
      return note === "asked" && !isInBackground && hasLogin(request)
        ? withNote(NextResponse.next(), "tried")
        : undefined;
    const { isAuthenticated } = await auth();
    // Without its refresh cookie, Clerk renews a login only on a full page load. Next.js does one when a click gets an error.
    // Not again after one was tried: the sign-in page sends on a login that the browser still has, and that would never end.
    if (
      !isAuthenticated &&
      method === "GET" &&
      isInBackground &&
      note !== "tried"
    )
      return withNote(
        new NextResponse(null, {
          status: 401,
          headers: { "Cache-Control": "no-store" },
        }),
        "asked",
      );
    await auth.protect();
    if (isInBackground || note === undefined) return;
    const response = NextResponse.next();
    response.cookies.delete(FULL_LOAD);
    return response;
  },
  { signInUrl: "/sign-in", signUpUrl: "/sign-up" },
);

export const config = {
  // Everything except Next.js's own files and static files, as in https://clerk.com/docs/reference/nextjs/clerk-middleware
  matcher: [
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    "/__clerk/(.*)",
  ],
};
