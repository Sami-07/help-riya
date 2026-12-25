import { ActionForm } from "@/components/action-form";
import { NameField, UrlField } from "@/components/text-field";
import { TickList } from "@/components/tick-list";
import { getSendersAndApps } from "@/lib/account";
import { addApp } from "@/lib/actions";
import { keepLastGood } from "@/lib/keep-last-good";

export default keepLastGood(async function AddApp() {
  const { senders } = await getSendersAndApps();
  return (
    <div className="max-w-xl space-y-6">
      <h1 className="text-3xl font-semibold tracking-tight">Add app</h1>
      <ActionForm action={addApp} button="Add app" workingText="Adding">
        <NameField placeholder="Orders app" />
        <UrlField />
        <TickList title="Senders it gets events from" items={senders} />
      </ActionForm>
    </div>
  );
});
