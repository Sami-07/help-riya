"use client";

import { Button } from "@/components/ui/button";

export default function LoadingFailed({ retry }: { retry: () => void }) {
  return (
    <main className="mx-auto max-w-xl px-5 py-20">
      <h1 className="text-3xl font-semibold tracking-tight">
        This page could not be loaded.
      </h1>
      <p className="mt-3 mb-6 text-muted-foreground">
        If you were saving something, check whether it was saved before you do
        it again.
      </p>
      <Button size="lg" onClick={retry}>
        Try again
      </Button>
    </main>
  );
}
