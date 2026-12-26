import { SampleEvent } from "database/client";
import { sampleEvents } from "database/sample-events";
import { findAppsReached, findTestBatch } from "database/test-batch";
import Link from "next/link";
import { SendSamples } from "@/components/send-samples";
import { SetUpTestButton } from "@/components/set-up-test-button";
import { TestAppSwitch } from "@/components/test-app-switch";
import { getAccount, getSendersAndApps, prisma } from "@/lib/account";
import { keepLastGood } from "@/lib/keep-last-good";

const samples = Object.values(SampleEvent).map((sample) => {
  const { kind, name } = sampleEvents[sample];
  return { sample, kind, name };
});

export default keepLastGood(async function TestPage() {
  const { id: accountId, timeZone } = await getAccount();
  const [{ senders, apps }, reached, last] = await Promise.all([
    getSendersAndApps(),
    findAppsReached(prisma, accountId),
    findTestBatch(prisma, accountId),
  ]);
  const [first, ...others] = senders
    .filter(({ kind }) => kind !== "other")
    // One press sends a Stripe payment whenever there is a Stripe sender.
    .toSorted(
      (one, other) =>
        Number(other.kind === "stripe") - Number(one.kind === "stripe"),
    )
    .map(({ id, kind, name }) => ({
      id,
      kind,
      name,
      apps: reached.filter(({ senderId }) => senderId === id),
    }));
  const testApps = apps.flatMap(
    ({ id, name, testAppSwitch, testAppWaitSeconds }) =>
      testAppSwitch
        ? [
            {
              id,
              name,
              position: testAppSwitch,
              waitSeconds: testAppWaitSeconds,
            },
          ]
        : [],
  );
  return (
    <div className="space-y-8">
      <h1 className="sr-only">Test</h1>
      <p className="text-muted-foreground">
        Try Catchup without setting anything up. A sender plays a service like
        Stripe. A test app plays your own server: it receives the events, and
        you choose how it answers.
      </p>
      {first ? (
        <section className="max-w-xl space-y-4">
          <h2 className="text-base font-semibold">Send events</h2>
          <SendSamples
            senders={[first, ...others]}
            samples={samples}
            last={last}
            timeZone={timeZone ?? "UTC"}
          />
        </section>
      ) : (
        <div className="grid max-w-xl gap-2 sm:grid-cols-[11rem_1fr] sm:items-center sm:gap-5">
          <SetUpTestButton />
          <p className="text-sm text-muted-foreground">
            Adds Stripe, Shopify and GitHub as senders, and two test apps that
            receive their events.
          </p>
        </div>
      )}
      {(first || testApps.length > 0) && (
        <section className="space-y-4">
          <h2 className="text-base font-semibold">Your test apps</h2>
          {testApps.length === 0 && (
            <p className="text-sm text-muted-foreground">
              No test apps yet.{" "}
              <Link href="/apps/new" className="underline underline-offset-4">
                Add one
              </Link>
              .
            </p>
          )}
          <div className="grid gap-6 lg:grid-cols-2 lg:gap-4">
            {testApps.map(({ id, name, position, waitSeconds }) => (
              <section key={id} aria-label={name} className="min-w-0 space-y-2">
                <h3 className="truncate text-sm font-medium">
                  <Link href={`/apps/${id}`} className="hover:underline">
                    {name}
                  </Link>
                </h3>
                <TestAppSwitch
                  appId={id}
                  position={position}
                  waitSeconds={waitSeconds}
                />
              </section>
            ))}
          </div>
        </section>
      )}
    </div>
  );
});
