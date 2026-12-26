import { ActionForm } from "@/components/action-form";
import { SenderKindAndName } from "@/components/sender-kind-and-name";
import { TickList } from "@/components/tick-list";
import { getSendersAndApps } from "@/lib/account";
import { addSender } from "@/lib/actions";
import { keepLastGood } from "@/lib/keep-last-good";

export default keepLastGood(async function AddSender() {
  const { senders, apps } = await getSendersAndApps();
  return (
    <div className="max-w-xl space-y-6">
      <h1 className="text-3xl font-semibold tracking-tight">Add sender</h1>
      <ActionForm action={addSender} button="Add sender" workingText="Adding">
        <SenderKindAndName taken={senders.map(({ name }) => name)} />
        <TickList title="Apps that get its events" items={apps} />
      </ActionForm>
    </div>
  );
});
