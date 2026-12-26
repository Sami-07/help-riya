"use client";

import { unstable_rethrow } from "next/navigation";
import { useOptimistic, useState, useTransition } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { linkApp } from "@/lib/actions";

/** Which repository holds the code of an app. A pick is saved at once. */
export function RepositoryPicker({
  appId,
  labelledBy,
  repositoryId,
  repositories,
  hasGithubSender,
  canRemove = false,
}: {
  appId: string;
  labelledBy: string;
  repositoryId: string | null;
  repositories: { id: string; fullName: string }[];
  hasGithubSender: boolean;
  canRemove?: boolean;
}) {
  const [shown, setShown] = useOptimistic(repositoryId);
  const [isWorking, startLinking] = useTransition();
  const [hasFailed, setHasFailed] = useState(false);
  const choices = [
    { value: null, label: canRemove ? "Not linked" : "Choose a repository" },
    ...repositories.map(({ id, fullName }) => ({ value: id, label: fullName })),
  ];
  return (
    <>
      <div className="flex max-w-full min-w-0 items-center gap-2">
        <Select
          items={choices}
          value={shown}
          onValueChange={(picked) => {
            if (isWorking || picked === shown) return;
            setHasFailed(false);
            startLinking(async () => {
              setShown(picked);
              try {
                await linkApp(appId, picked);
              } catch (error) {
                unstable_rethrow(error);
                setHasFailed(true);
              }
            });
          }}
        >
          <SelectTrigger
            aria-labelledby={labelledBy}
            className="max-w-full min-w-0"
          >
            <SelectValue>
              {(picked: string | null) => (
                <span className="truncate">
                  {choices.find(({ value }) => value === picked)?.label}
                </span>
              )}
            </SelectValue>
          </SelectTrigger>
          <SelectContent
            align="start"
            alignItemWithTrigger={false}
            className="w-auto max-w-(--available-width) min-w-(--anchor-width)"
          >
            {(canRemove ? choices : choices.slice(1)).map(
              ({ value, label }) => (
                <SelectItem key={value} value={value}>
                  <span className="min-w-0 break-all whitespace-normal">
                    {label}
                  </span>
                </SelectItem>
              ),
            )}
            {repositories.length === 0 && (
              <p className="max-w-64 px-1.5 py-1 text-sm text-muted-foreground">
                {hasGithubSender
                  ? "No repository yet. Each one shows here from its first GitHub event."
                  : "Nothing to pick yet. Add GitHub as a sender, and each repository shows here from its first event."}
              </p>
            )}
          </SelectContent>
        </Select>
        {isWorking && <Spinner className="size-3.5 shrink-0" />}
      </div>
      {hasFailed && (
        <p role="alert" className="w-full text-trouble">
          No answer came back, so this may not be saved. Try again.
        </p>
      )}
    </>
  );
}
