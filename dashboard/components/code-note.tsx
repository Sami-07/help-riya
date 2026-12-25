import type { findCodeLine } from "database/merge";
import { cn } from "cn";
import { useId } from "react";
import { RepositoryPicker } from "./repository-picker";

/** The code merged before an outage, or the picker that links its app to a repository. */
export function CodeNote({
  appId,
  code,
  isShort = false,
}: {
  appId: string;
  code: Awaited<ReturnType<typeof findCodeLine>>;
  /** Only the newest merge. */
  isShort?: boolean;
}) {
  const lineId = useId();
  if (!code) return null;
  const { form, line, earlier } = code;
  if ("repositories" in code) {
    // With nothing to pick, it would ask for what she cannot do here.
    if (code.repositories.length === 0) return null;
    return (
      <div className="flex flex-wrap items-center gap-2 py-1 text-sm">
        <span id={lineId}>{line}</span>
        <RepositoryPicker
          appId={appId}
          labelledBy={lineId}
          repositoryId={null}
          repositories={code.repositories}
        />
      </div>
    );
  }
  return (
    <div className="text-sm break-words">
      <p className={cn(form === "may_be_related" && "font-medium")}>{line}</p>
      {!isShort &&
        earlier.map((text, index) => (
          <p key={index} className="text-muted-foreground">
            {text}
          </p>
        ))}
    </div>
  );
}
