import { receivingUrl } from "database/account";
import { notFound } from "next/navigation";
import { ActionForm } from "@/components/action-form";
import { CopyButton } from "@/components/copy-button";
import { NameField } from "@/components/text-field";
import { getSendersAndApps } from "@/lib/account";
import { renameSender } from "@/lib/actions";
import { keepLastGood } from "@/lib/keep-last-good";
import { lastEvent } from "@/lib/last-event";
import { getReceiverUrl } from "@/lib/receiver-url";

export default keepLastGood(async function SenderPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const { senders } = await getSendersAndApps();
  const sender = senders.find((one) => one.id === id);
  if (!sender) notFound();
  const url = receivingUrl(getReceiverUrl(), sender);
  return (
    <div className="max-w-xl space-y-8">
      <div>
        <h1 className="text-3xl font-semibold tracking-tight break-words">
          {sender.name}
        </h1>
        <p className="mt-1 text-sm text-muted-foreground first-letter:uppercase">
          {lastEvent(sender.lastEventAt)}
        </p>
      </div>
      <section className="space-y-2">
        <h2 className="text-sm font-medium">Receiving URL</h2>
        <div className="flex flex-col items-start gap-3 rounded-lg border p-3 sm:flex-row sm:items-center">
          <code className="min-w-0 flex-1 font-mono text-xs break-all">
            {url}
          </code>
          <CopyButton text={url} />
        </div>
        <p className="text-sm text-muted-foreground">
          Give this address to the service. Every event it sends here is saved.
        </p>
      </section>
      <ActionForm
        action={renameSender.bind(null, sender.id)}
        button="Save"
        workingText="Saving"
      >
        <NameField key={sender.name} defaultValue={sender.name} />
      </ActionForm>
    </div>
  );
});
