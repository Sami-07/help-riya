import { listReceipts } from "database/test-app";
import { notFound } from "next/navigation";
import { z } from "zod";
import { ActionForm } from "@/components/action-form";
import { TestAppSwitch } from "@/components/test-app-switch";
import { NameField, UrlField } from "@/components/text-field";
import { SHOWN_AT_A_TIME, WhatCameIn } from "@/components/what-came-in";
import { getAccount, getSendersAndApps, prisma } from "@/lib/account";
import { changeApp } from "@/lib/actions";
import { keepLastGood } from "@/lib/keep-last-good";

// Whatever cannot be read in the address is left out.
const shown = z.coerce
  .number()
  .int()
  .positive()
  .max(1_000_000)
  .catch(SHOWN_AT_A_TIME);

export default keepLastGood(async function AppPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ show?: string | string[] }>;
}) {
  const { id } = await params;
  const limit = shown.parse((await searchParams).show);
  const { id: accountId } = await getAccount();
  const { apps } = await getSendersAndApps();
  const app = apps.find((one) => one.id === id);
  if (!app) notFound();
  // Read here and not in a component below, where `keepLastGood` would not see it fail.
  const receipts =
    app.testAppSwitch && (await listReceipts(prisma, accountId, app.id, limit));
  return (
    <div className="max-w-xl space-y-8">
      <div>
        <h1 className="text-3xl font-semibold tracking-tight break-words">
          {app.name}
        </h1>
        <p className="mt-1 font-mono text-xs break-all text-muted-foreground">
          {app.url}
        </p>
        {app.testAppSwitch && (
          <p className="mt-1 text-sm text-muted-foreground">Test app</p>
        )}
      </div>
      {app.testAppSwitch && (
        <>
          <section className="space-y-3">
            <h2 className="text-base font-semibold">Switch</h2>
            <TestAppSwitch appId={app.id} position={app.testAppSwitch} />
          </section>
          {receipts && <WhatCameIn appId={app.id} {...receipts} />}
          <section className="space-y-1 text-sm">
            <h2 className="text-base font-semibold">
              Message me after the app has been failing for
            </h2>
            <p>{minutes(app.minutesBeforeFailingMessage)}</p>
            <p className="text-muted-foreground">
              Test apps start at 1 minute so you can see it quickly. Your own
              apps start at 30.
            </p>
          </section>
        </>
      )}
      <ActionForm
        action={changeApp.bind(null, app.id)}
        button="Save"
        workingText="Saving"
      >
        <NameField key={app.name} defaultValue={app.name} />
        {!app.testAppSwitch && (
          <UrlField key={app.url} defaultValue={app.url} />
        )}
      </ActionForm>
    </div>
  );
});

const minutes = (number: number) =>
  `${String(number)} ${number === 1 ? "minute" : "minutes"}`;
