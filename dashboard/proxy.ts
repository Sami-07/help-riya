import { clerkClient, clerkMiddleware } from "@clerk/nextjs/server";
import { NextResponse, type NextRequest } from "next/server";

const OPEN_TO_VISITORS = /^\/sign-(in|up)(\/|$)/;

export default clerkMiddleware(
  async (auth, request) => {
    if (OPEN_TO_VISITORS.test(request.nextUrl.pathname)) return;
    const { isAuthenticated } = await auth();
    // Without its refresh cookie, Clerk renews an expired token only on a full page load. Next.js does one when a click gets an error.
    if (!isAuthenticated && (await needsFullLoad(request)))
      return new NextResponse(null, {
        status: 401,
        headers: { "Cache-Control": "no-store" },
      });
    await auth.protect();
  },
  { signInUrl: "/sign-in", signUpUrl: "/sign-up" },
);

/** Whether this is a click or a refresh inside the dashboard, and Clerk would do more for the same page loaded in full. */
async function needsFullLoad({ method, headers, url }: NextRequest) {
  if (method !== "GET" || headers.get("sec-fetch-dest") !== "empty")
    return false;
  // The sign-in page sends on a login that the browser still has. If a full load led there, another one would do so again, without end.
  const cameFrom = URL.parse(headers.get("referer") ?? "")?.pathname ?? "";
  if (OPEN_TO_VISITORS.test(cameFrom)) return false;
  const fullLoad = new Headers(headers);
  fullLoad.set("sec-fetch-dest", "document");
  const clerk = await clerkClient();
  const { status } = await clerk.authenticateRequest(
    new Request(url, { headers: fullLoad }),
  );
  return status !== "signed-out";
}

export const config = {
  // Everything except Next.js's own files and static files, as in https://clerk.com/docs/reference/nextjs/clerk-middleware
  matcher: [
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    "/__clerk/(.*)",
  ],
};
