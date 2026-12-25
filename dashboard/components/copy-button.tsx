"use client";

import { useEffect, useState, type ComponentProps } from "react";
import { Button } from "@/components/ui/button";

export function CopyButton({
  text,
  ...props
}: ComponentProps<typeof Button> & { text: string }) {
  const [result, setResult] = useState<"Copied" | "Not copied">();
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => {
      setResult(undefined);
    }, 2_000);
    return () => {
      clearTimeout(timer);
    };
  }, [result]);
  return (
    <Button
      variant="outline"
      {...props}
      onClick={() => {
        navigator.clipboard.writeText(text).then(
          () => {
            setResult("Copied");
          },
          () => {
            setResult("Not copied");
          },
        );
      }}
    >
      {result ?? "Copy"}
    </Button>
  );
}
