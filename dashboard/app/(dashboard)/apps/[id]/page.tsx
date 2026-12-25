import { notFound } from "next/navigation";
import { ActionForm } from "@/components/action-form";
import { NameField, UrlField } from "@/components/text-field";
import { getSendersAndApps } from "@/lib/account";
import { changeApp } from "@/lib/actions";
import { keepLastGood } from "@/lib/keep-last-good";

export default keepLastGood(async function AppPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const { apps } = await getSendersAndApps();
  const app = apps.find((one) => one.id === id);
  if (!app) notFound();
  return (
    <div className="max-w-xl space-y-8">
      <div>
        <h1 className="text-3xl font-semibold tracking-tight break-words">
          {app.name}
        </h1>
        <p className="mt-1 font-mono text-xs break-all text-muted-foreground">
          {app.url}
        </p>
      </div>
      <ActionForm
        action={changeApp.bind(null, app.id)}
        button="Save"
        workingText="Saving"
      >
        <NameField key={app.name} defaultValue={app.name} />
        <UrlField key={app.url} defaultValue={app.url} />
      </ActionForm>
    </div>
  );
});
