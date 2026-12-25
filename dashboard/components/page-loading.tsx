import { Spinner } from "@/components/ui/spinner";

export function PageLoading() {
  return (
    <div data-loading className="grid min-h-[60vh] place-items-center">
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner aria-hidden className="size-5" />
        Loading
      </p>
    </div>
  );
}
