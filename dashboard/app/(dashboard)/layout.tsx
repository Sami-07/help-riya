import Link from "next/link";
import type { ReactNode } from "react";
import { KeepReading } from "@/components/keep-reading";
import { Logo } from "@/components/logo";
import { MenuLink } from "@/components/menu-link";
import { SaveTimeZone } from "@/components/save-time-zone";
import { SignOutButton } from "@/components/sign-out-button";
import { getAccount, getSendersAndApps } from "@/lib/account";
import { keepLastGood } from "@/lib/keep-last-good";
import { lastEvent } from "@/lib/last-event";

export default keepLastGood(async function DashboardLayout({
  children,
}: {
  children: ReactNode;
}) {
  const { email } = await getAccount();
  const { senders, apps } = await getSendersAndApps();
  return (
    <div className="min-h-screen md:grid md:grid-cols-[13rem_minmax(0,1fr)]">
      <KeepReading />
      <SaveTimeZone />
      <aside className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b bg-muted/40 p-3 md:sticky md:top-0 md:h-screen md:flex-col md:flex-nowrap md:overflow-y-auto md:items-stretch md:border-r md:border-b-0">
        <Link href="/" className="px-2">
          <Logo />
        </Link>
        <nav className="order-last flex w-full gap-1 overflow-x-auto text-sm md:order-none md:flex-col md:overflow-x-visible">
          <MenuLink href="/">Home</MenuLink>
          <MenuHeading>Apps</MenuHeading>
          {apps.map((app) => (
            <MenuLink
              key={app.id}
              href={`/apps/${app.id}`}
              className="max-w-48 md:max-w-none"
            >
              <span className="block truncate">{app.name}</span>
              {app.kind === "test_app" && (
                <span className="hidden text-xs font-normal text-muted-foreground md:block">
                  Test app
                </span>
              )}
            </MenuLink>
          ))}
          <MenuLink href="/apps/new" className="text-muted-foreground">
            Add app
          </MenuLink>
          <MenuHeading>Senders</MenuHeading>
          {senders.map((sender) => (
            <MenuLink
              key={sender.id}
              href={`/senders/${sender.id}`}
              className="hidden md:block"
            >
              <span className="block truncate">{sender.name}</span>
              <span className="block text-xs font-normal text-muted-foreground">
                {lastEvent(sender.lastEventAt)}
              </span>
            </MenuLink>
          ))}
          <MenuLink href="/senders/new" className="text-muted-foreground">
            Add sender
          </MenuLink>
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
      <main className="min-w-0 p-4">{children}</main>
    </div>
  );
});

function MenuHeading({ children }: { children: string }) {
  return (
    <h2 className="mt-4 hidden px-2 text-xs tracking-wide text-muted-foreground uppercase md:block">
      {children}
    </h2>
  );
}
