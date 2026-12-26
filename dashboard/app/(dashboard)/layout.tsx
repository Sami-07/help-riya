import { cn } from "cn";
import { findStatusLine } from "database/home";
import { Plus } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { AccountBlock, AccountMenu } from "@/components/account-menu";
import { KeepReading } from "@/components/keep-reading";
import { Logo } from "@/components/logo";
import { MenuLink } from "@/components/menu-link";
import { MenuMore } from "@/components/menu-more";
import { SaveTimeZone } from "@/components/save-time-zone";
import { SearchBox } from "@/components/search-box";
import { StatusLine } from "@/components/status-line";
import { buttonVariants } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { getAccount, getSendersAndApps, prisma } from "@/lib/account";
import { keepLastGood } from "@/lib/keep-last-good";
import { lastEvent } from "@/lib/last-event";

export default keepLastGood(async function DashboardLayout({
  children,
}: {
  children: ReactNode;
}) {
  const { id: accountId, email } = await getAccount();
  // No page waits for this one line, or goes away because it could not be read.
  const status = findStatusLine(prisma, accountId).catch((error: unknown) => {
    console.error("The status line could not be read:", error);
    return null;
  });
  const { senders, apps } = await getSendersAndApps();
  return (
    <div className="min-h-screen md:grid md:grid-cols-[13rem_minmax(0,1fr)]">
      <SaveTimeZone />
      <aside className="flex flex-col gap-2 border-b bg-muted/40 p-3 md:sticky md:top-0 md:h-dvh md:border-r md:border-b-0">
        <div className="flex items-center justify-between">
          <Link href="/" className="px-2">
            <Logo />
          </Link>
          <AccountMenu email={email} />
        </div>
        <nav className="flex flex-wrap gap-1 text-sm md:-mx-3 md:-my-1 md:flex-1 md:flex-col md:flex-nowrap md:overflow-y-auto md:px-3 md:py-1">
          <MenuLink href="/">Home</MenuLink>
          <MenuLink href="/events">Events</MenuLink>
          <MenuLink href="/test">Test</MenuLink>
          <MenuLink href="/messages">Messages</MenuLink>
          <MenuMore>
            <MenuHeading add="Add app" href="/apps/new">
              Apps
            </MenuHeading>
            {apps.map((app) => (
              <MenuLink
                key={app.id}
                href={`/apps/${app.id}`}
                className="truncate"
              >
                {app.name}
              </MenuLink>
            ))}
            {apps.length === 0 && (
              <MenuLink href="/apps/new" className="text-muted-foreground">
                Add app
              </MenuLink>
            )}
            <MenuHeading add="Add sender" href="/senders/new">
              Senders
            </MenuHeading>
            {senders.map((sender) => (
              <MenuLink key={sender.id} href={`/senders/${sender.id}`}>
                <span className="block truncate">{sender.name}</span>
                <span className="block text-xs font-normal text-muted-foreground">
                  {lastEvent(sender.lastEventAt)}
                </span>
              </MenuLink>
            ))}
            {senders.length === 0 && (
              <MenuLink href="/senders/new" className="text-muted-foreground">
                Add sender
              </MenuLink>
            )}
          </MenuMore>
        </nav>
        <AccountBlock email={email} />
      </aside>
      <div className="min-w-0">
        <KeepReading>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b px-4 py-2 text-sm">
            <StatusLine status={status} />
            <SearchBox className="ml-auto w-full sm:w-64" />
          </div>
          <main className="p-4">{children}</main>
        </KeepReading>
      </div>
    </div>
  );
});

function MenuHeading({
  children,
  add,
  href,
}: {
  children: string;
  add: string;
  href: string;
}) {
  return (
    <div className="mt-1 flex items-center justify-between pl-2 md:mt-3">
      <h2 className="text-xs tracking-wide text-muted-foreground uppercase">
        {children}
      </h2>
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger
            render={
              <MenuLink
                href={href}
                aria-label={add}
                className={cn(
                  buttonVariants({ variant: "ghost", size: "icon-xs" }),
                  "p-0 text-muted-foreground focus-visible:text-foreground max-md:size-10",
                )}
              >
                <Plus aria-hidden className="size-4" />
              </MenuLink>
            }
          />
          <TooltipContent>{add}</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    </div>
  );
}
