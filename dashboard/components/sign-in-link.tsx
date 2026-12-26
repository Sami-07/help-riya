import Link from "next/link";
import type { ReactNode } from "react";

/** A link between the sign-in pages, which keeps the page first asked for. */
export function SignInLink({
  href,
  redirectUrl,
  children,
}: {
  href: string;
  redirectUrl?: string;
  children: ReactNode;
}) {
  const search = new URLSearchParams(
    redirectUrl ? { redirect_url: redirectUrl } : {},
  );
  return (
    <Link
      href={redirectUrl ? `${href}?${search.toString()}` : href}
      className="text-foreground underline underline-offset-4"
    >
      {children}
    </Link>
  );
}
