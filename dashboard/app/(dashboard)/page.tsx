import Link from "next/link";
import type { ReactNode } from "react";
import { buttonVariants } from "@/components/ui/button";
import { getSendersAndApps } from "@/lib/account";
import { keepLastGood } from "@/lib/keep-last-good";
import { lastEvent } from "@/lib/last-event";

export default keepLastGood(async function Home() {
  const { senders, apps } = await getSendersAndApps();
  if (senders.length === 0 && apps.length === 0) return <NothingSetUp />;
  return (
    <div className="space-y-8">
      <h1 className="sr-only">Home</h1>
      <Group title="Your apps">
        {apps.map((app) => (
          <Row
            key={app.id}
            href={`/apps/${app.id}`}
            name={app.name}
            label={app.kind === "test_app" ? "Test app" : undefined}
          >
            <span className="font-mono text-xs">{app.url}</span>
          </Row>
        ))}
        {apps.length === 0 && (
          <Empty>
            No apps yet. Events are saved, and sent on from when you add an app.
          </Empty>
        )}
      </Group>
      <Group title="Your senders">
        {senders.map((sender) => (
          <Row
            key={sender.id}
            href={`/senders/${sender.id}`}
            name={sender.name}
          >
            {lastEvent(sender.lastEventAt)}
          </Row>
        ))}
        {senders.length === 0 && (
          <Empty>No senders yet. Add one to get its receiving URL.</Empty>
        )}
      </Group>
    </div>
  );
});

function NothingSetUp() {
  return (
    <div className="mx-auto max-w-xl px-1 py-16">
      <h1 className="text-3xl font-semibold tracking-tight">
        Nothing is set up yet.
      </h1>
      <p className="mt-3 text-muted-foreground">
        Catchup sits between the services that send you events and your own
        apps. It saves every event, sends it on, and tries again by itself when
        an app is down.
      </p>
      <div className="mt-10 grid gap-2 sm:grid-cols-[11rem_1fr] sm:items-center sm:gap-5">
        <Link
          href="/apps/new"
          className={buttonVariants({ variant: "outline", size: "lg" })}
        >
          Add your own app
        </Link>
        <p className="text-sm text-muted-foreground">
          For a server you already run.
        </p>
      </div>
    </div>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2 className="mb-3 text-base font-semibold">{title}</h2>
      <ul className="divide-y rounded-lg border text-sm">{children}</ul>
    </section>
  );
}

function Row({
  href,
  name,
  label,
  children,
}: {
  href: string;
  name: string;
  label?: string | undefined;
  children: ReactNode;
}) {
  return (
    <li>
      <Link
        href={href}
        className="flex flex-col gap-1 px-3 py-3 hover:bg-muted/30 sm:flex-row sm:items-baseline sm:justify-between sm:gap-6"
      >
        <span className="flex min-w-0 gap-2 sm:max-w-1/2 sm:shrink-0">
          <span className="truncate font-medium">{name}</span>
          {label && (
            <span className="shrink-0 text-muted-foreground">{label}</span>
          )}
        </span>
        <span className="min-w-0 truncate text-muted-foreground">
          {children}
        </span>
      </Link>
    </li>
  );
}

function Empty({ children }: { children: string }) {
  return <li className="px-3 py-3 text-muted-foreground">{children}</li>;
}
