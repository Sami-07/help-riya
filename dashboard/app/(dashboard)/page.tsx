import { findEventPanel } from "database/event-panel";
import { cn } from "cn";
import { findNewerAndOlder, matching } from "database/events";
import { findHome } from "database/home";
import { findHomeTable } from "database/home-table";
import { findBesideInOutage } from "database/outage";
import { findOutagePanel } from "database/outage-panel";
import Link from "next/link";
import { EventPanel, NewerOlder } from "@/components/event-panel";
import { HomeRows } from "@/components/home-rows";
import { HomeTable } from "@/components/home-table";
import { OutagePanel } from "@/components/outage-panel";
import { SetUpTestButton } from "@/components/set-up-test-button";
import { buttonVariants } from "@/components/ui/button";
import { getAccount, getSendersAndApps, prisma } from "@/lib/account";
import { homeHref, readHomeAddress } from "@/lib/home-address";
import { keepLastGood } from "@/lib/keep-last-good";

export default keepLastGood(async function Home({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const {
    outage: outageId,
    event: eventId,
    show,
  } = readHomeAddress(await searchParams);
  const { senders, apps } = await getSendersAndApps();
  if (senders.length === 0 && apps.length === 0) return <NothingSetUp />;
  const hasGithubSender = senders.some(({ kind }) => kind === "github");
  const { id: accountId, timeZone: savedTimeZone } = await getAccount();
  // The browser's is saved the moment a new account first opens the dashboard.
  const timeZone = savedTimeZone ?? "UTC";
  const [home, table, outage, event] = await Promise.all([
    findHome(prisma, accountId, timeZone),
    // Home does not go away because the table could not be read.
    findHomeTable(prisma, accountId).catch((error: unknown) => {
      console.error("The table on Home could not be read:", error);
      return null;
    }),
    outageId
      ? findOutagePanel(prisma, accountId, outageId, timeZone, show)
      : null,
    eventId ? findEventPanel(prisma, accountId, eventId, timeZone) : null,
  ]);
  const beside = event && (await findBeside(accountId, event.id, outage));
  const hrefTo = (id: string | null | undefined) =>
    id ? homeHref({ outage: outageId, show, event: id }) : null;
  return (
    <div className="pt-4 pb-3">
      <p className="text-sm text-muted-foreground">{now(timeZone)}</p>
      <h1 className="mt-2 text-4xl leading-[1.1] font-semibold tracking-tight text-balance break-words sm:text-5xl">
        {home.sentence}
      </h1>
      <p className="mt-4 text-lg break-words text-muted-foreground">
        {home.under}
      </p>
      {apps.length === 0 &&
        // "Set up a test" leaves an account that has one of its three senders as it is.
        (senders.every(({ kind }) => kind === "other") ? (
          <WaysToStart />
        ) : (
          <Link
            href="/apps/new"
            className={cn(buttonVariants({ size: "lg" }), "mt-8")}
          >
            Add your own app
          </Link>
        ))}
      <div className="mt-10 space-y-8">
        <HomeRows
          home={home}
          hasGithubSender={hasGithubSender}
          timeZone={timeZone}
        />
        {table ? (
          <HomeTable table={table} home={home} timeZone={timeZone} />
        ) : (
          <p className="text-sm text-muted-foreground">
            The last 24 hours of your apps could not be read just now.
          </p>
        )}
      </div>
      {outage && !event && (
        <OutagePanel
          outage={outage}
          hasGithubSender={hasGithubSender}
          timeZone={timeZone}
          show={show}
          tryNow={home.happeningNow
            .filter((row) => row.kind === "failing")
            .find((row) => row.isTried && row.outageId === outage.id)}
        />
      )}
      {event && (
        <EventPanel
          event={event}
          timeZone={timeZone}
          closeHref={homeHref({ outage: outage?.id, show })}
          failureHref={
            outage ? homeHref({ outage: outage.id, show }) : undefined
          }
          beside={
            <NewerOlder
              newerHref={hrefTo(beside?.newer)}
              olderHref={hrefTo(beside?.older)}
              position={
                beside?.place
                  ? `${beside.place.toLocaleString("en-IN")} of ${beside.count.toLocaleString("en-IN")}`
                  : null
              }
            />
          }
        />
      )}
    </div>
  );
});

/** The events next to this one in the list that it was opened from: those of the outage, or else the stuck ones. */
async function findBeside(
  accountId: string,
  eventId: string,
  outage: Awaited<ReturnType<typeof findOutagePanel>>,
) {
  if (outage) return findBesideInOutage(prisma, outage.id, eventId);
  const stuck = { state: "stuck" } as const;
  const [beside, count] = await Promise.all([
    findNewerAndOlder(prisma, accountId, stuck, eventId),
    prisma.event.count({ where: matching(accountId, stuck) }),
  ]);
  return { ...beside, count };
}

/** "Thursday 24 December, 08:52" */
function now(timeZone: string) {
  const at = new Date();
  const day = at.toLocaleDateString("en-GB", {
    timeZone,
    weekday: "long",
    day: "numeric",
    month: "long",
  });
  const time = at.toLocaleTimeString("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
  });
  return `${day.replace(",", "")}, ${time}`;
}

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
      <WaysToStart />
    </div>
  );
}

function WaysToStart() {
  return (
    <div className="mt-10 grid gap-2 sm:grid-cols-[11rem_1fr] sm:items-center sm:gap-x-5 sm:gap-y-6">
      <SetUpTestButton />
      <p className="mb-4 text-sm text-muted-foreground sm:mb-0">
        Adds Stripe, Shopify and GitHub as senders, and two test apps that
        receive their events.
      </p>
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
  );
}
