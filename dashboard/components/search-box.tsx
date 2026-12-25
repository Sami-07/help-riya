"use client";

import { readSearch, SHORTEST_SEARCH } from "database/events";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState, useTransition } from "react";
import { useHoldReading } from "@/components/keep-reading";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { eventsHref } from "@/lib/events-address";

const LONGEST_SEARCH = 500;

/** Shows the search of the open page until she types another. What it finds is on the Events page. Empty, it finds all. */
export function SearchBox({ className }: { className?: string }) {
  const router = useRouter();
  const searched = useSearchParams().get("search") ?? "";
  const page = `${usePathname()} ${searched}`;
  const [typedOn, setTypedOn] = useState(page);
  const [typed, setTyped] = useState<string>();
  const [sent, setSent] = useState<string>();
  const [problem, setProblem] = useState<string>();
  if (page !== typedOn) {
    setTypedOn(page);
    setSent(undefined);
    // Not what she went on typing while her search was loading.
    if (searched !== sent || typed?.trim() === sent) setTyped(undefined);
    setProblem(undefined);
  }
  const [isSearching, startSearching] = useTransition();
  useHoldReading(isSearching);
  const text = typed ?? searched;
  return (
    <>
      <form
        role="search"
        className={className}
        onSubmit={(event) => {
          event.preventDefault();
          const search = text.trim() && readSearch(text);
          if (search === null) {
            setProblem(
              `Type at least ${String(SHORTEST_SEARCH)} characters to search.`,
            );
            return;
          }
          if (search.length > LONGEST_SEARCH) {
            setProblem(
              `Type at most ${String(LONGEST_SEARCH)} characters to search.`,
            );
            return;
          }
          setSent(search);
          startSearching(() => {
            router.push(eventsHref({ search }));
          });
        }}
      >
        <div className="relative">
          <Input
            aria-label="Search events"
            placeholder="Find an email, order or event ID"
            autoComplete="off"
            enterKeyHint="search"
            value={text}
            className={isSearching ? "pr-8" : undefined}
            onChange={(event) => {
              setTyped(event.target.value);
              setProblem(undefined);
            }}
          />
          {isSearching && <Spinner className="absolute top-2 right-2.5" />}
        </div>
      </form>
      {problem && (
        <p role="alert" className="w-full text-sm sm:text-right">
          {problem}
        </p>
      )}
    </>
  );
}
