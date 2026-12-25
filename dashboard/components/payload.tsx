"use client";

import { cn } from "cn";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { count } from "@/lib/count";
import { cutShort, LINES_SHOWN } from "@/lib/cut-short";
import { CopyButton } from "./copy-button";

export function Payload({ text }: { text: string }) {
  const [showsAll, setShowsAll] = useState(false);
  const [wraps, setWraps] = useState(true);
  const { lines, shown, isCutInLine } = cutShort(text);
  const isLong = shown.length < text.length;
  return (
    <div>
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          {count(lines, "line")}, {(new Blob([text]).size / 1024).toFixed(1)} KB
        </span>
        <span className="flex items-center gap-3">
          <Button
            variant="link"
            size="xs"
            className="px-0 text-muted-foreground"
            onClick={() => {
              setWraps(!wraps);
            }}
          >
            {wraps ? "Don't wrap long lines" : "Wrap long lines"}
          </Button>
          <CopyButton
            text={text}
            variant="link"
            size="xs"
            className="px-0 text-muted-foreground"
          />
        </span>
      </div>
      <pre
        className={cn(
          "max-h-[28rem] overflow-auto rounded-md bg-muted p-3 font-mono text-xs leading-5",
          wraps && "wrap-anywhere whitespace-pre-wrap",
        )}
      >
        {showsAll ? text : shown}
      </pre>
      {isLong && (
        <Button
          variant="link"
          size="xs"
          className="mt-1 px-0 text-muted-foreground"
          onClick={() => {
            setShowsAll(!showsAll);
          }}
        >
          {showsAll
            ? isCutInLine
              ? "Show the start only"
              : `Show the first ${String(LINES_SHOWN)} lines only`
            : lines > LINES_SHOWN
              ? `Show all ${count(lines, "line")}`
              : "Show all of it"}
        </Button>
      )}
    </div>
  );
}
