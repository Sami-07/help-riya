import { findStatusLine } from "database/home";
import Link from "next/link";
import type { ReactNode } from "react";
import { KeepReading } from "@/components/keep-reading";
import { Logo } from "@/components/logo";
import { MenuLink } from "@/components/menu-link";
import { MenuMore } from "@/components/menu-more";
import { SaveTimeZone } from "@/components/save-time-zone";
import { SearchBox } from "@/components/search-box";
import { SignOutButton } from "@/components/sign-out-button";
import { StatusLine } from "@/components/status-line";
import { getAccount, getSendersAndApps, prisma } from "@/lib/account";
import { keepLastGood } from "@/lib/keep-last-good";
import { lastEvent } from "@/lib/last-event";

export default keepLastGood(async function DashboardLayout({
  children,
}: {
  children: ReactNode;
}) {
  const { id: accountId, email } = await getAccount();
  const [{ senders, apps }, status] = await Promise.all([
    getSendersAndApps(),
    // No page goes away because this one line could not be read.
    findStatusLine(prisma, accountId).catch((error: unknown) => {
      console.error("The status line could not be read:", error);
      return null;
    }),
  ]);
  return (
    <div className="min-h-screen md:grid md:grid-cols-[13rem_minmax(0,1fr)]">
      <SaveTimeZone />
      <aside className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b bg-muted/40 p-3 md:sticky md:top-0 md:h-screen md:flex-col md:flex-nowrap md:overflow-y-auto md:items-stretch md:border-r md:border-b-0">
        <Link href="/" className="px-2">
          <Logo />
        </Link>
        <nav className="order-last flex w-full flex-wrap gap-1 text-sm md:order-none md:flex-col md:flex-nowrap">
          <MenuLink href="/">Home</MenuLink>
          <MenuLink href="/events">Events</MenuLink>
          <MenuLink href="/test">Test</MenuLink>
          <MenuLink href="/messages">Messages</MenuLink>
          <MenuMore>
            <MenuHeading>Apps</MenuHeading>
            {apps.map((app) => (
              <MenuLink
                key={app.id}
                href={`/apps/${app.id}`}
                className="truncate"
              >
                {app.name}
              </MenuLink>
            ))}
            <MenuLink href="/apps/new" className="text-muted-foreground">
              Add app
            </MenuLink>
            <MenuHeading>Senders</MenuHeading>
            {senders.map((sender) => (
              <MenuLink key={sender.id} href={`/senders/${sender.id}`}>
                <span className="block truncate">{sender.name}</span>
                <span className="block text-xs font-normal text-muted-foreground">
                  {lastEvent(sender.lastEventAt)}
                </span>
              </MenuLink>
            ))}
            <MenuLink href="/senders/new" className="text-muted-foreground">
              Add sender
            </MenuLink>
          </MenuMore>
        </nav>
        <div className="ml-auto md:mt-auto md:ml-0 md:space-y-2 md:px-2">
          <p
            className="hidden truncate text-xs text-muted-foreground md:block"
            title={email}
          >
            {email}
          </p>
          <SignOutButton />
        </div>
      </aside>
      <div className="min-w-0">
        <KeepReading>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b px-4 py-2 text-sm">
            {status && <StatusLine {...status} />}
            <SearchBox className="ml-auto w-full sm:w-64" />
          </div>
          <main className="p-4">{children}</main>
        </KeepReading>
      </div>
    </div>
  );
});

function MenuHeading({ children }: { children: string }) {
  return (
    <h2 className="mt-4 px-2 text-xs tracking-wide text-muted-foreground uppercase">
      {children}
    </h2>
  );
}
