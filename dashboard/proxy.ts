import { clerkMiddleware } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";

const OPEN_TO_VISITORS = /^\/sign-(in|up)(\/|$)/;
const FULL_LOAD = "full_load";

/** Notes how far a full load has come: "asked" for, or "tried" and it led to sign-in. */
function withNote(response: NextResponse, note: "asked" | "tried") {
  response.cookies.set(FULL_LOAD, note, {
    httpOnly: true,
    maxAge: 30,
    path: "/",
    sameSite: "lax",
  });
  return response;
}

export default clerkMiddleware(
  async (auth, request) => {
    const { method, headers, cookies, nextUrl } = request;
    const note = cookies.get(FULL_LOAD)?.value;
    const isInBackground =
      method === "GET" && headers.get("sec-fetch-dest") === "empty";
    if (OPEN_TO_VISITORS.test(nextUrl.pathname))
      return note === "asked" && !isInBackground
        ? withNote(NextResponse.next(), "tried")
        : undefined;
    const { isAuthenticated } = await auth();
    // Without its refresh cookie, Clerk renews a login only on a full page load. Next.js does one when a click gets an error.
    // Not again after one was tried: the sign-in page sends on a login that the browser still has, and that would never end.
    if (!isAuthenticated && isInBackground && note !== "tried")
      return withNote(
        new NextResponse(null, {
          status: 401,
          headers: { "Cache-Control": "no-store" },
        }),
        "asked",
      );
    await auth.protect();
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
