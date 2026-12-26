import { clerkMiddleware } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";

const OPEN_TO_VISITORS = /^\/sign-(in|up)(\/|$)/;

export default clerkMiddleware(
  async (auth, request) => {
    if (OPEN_TO_VISITORS.test(request.nextUrl.pathname)) return;
    const { isAuthenticated } = await auth();
    // Clerk renews an expired token only on a full page load, and Next.js does one when a click or a refresh gets an error.
    if (
      !isAuthenticated &&
      request.method === "GET" &&
      request.headers.get("sec-fetch-dest") === "empty"
    )
      return new NextResponse(null, {
        status: 401,
        headers: { "Cache-Control": "no-store" },
      });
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
