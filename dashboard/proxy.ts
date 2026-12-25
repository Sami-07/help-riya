import { clerkMiddleware } from "@clerk/nextjs/server";

const OPEN_TO_VISITORS = /^\/sign-(in|up)(\/|$)/;

export default clerkMiddleware(
  async (auth, request) => {
    if (!OPEN_TO_VISITORS.test(request.nextUrl.pathname)) await auth.protect();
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
