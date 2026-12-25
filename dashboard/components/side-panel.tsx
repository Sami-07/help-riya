"use client";

import { useRouter } from "next/navigation";
import { useRef, useTransition, type ReactNode } from "react";
import { SearchBox } from "@/components/search-box";
import { Sheet, SheetContent } from "@/components/ui/sheet";

/** Opens from the right for as long as the address names what it shows. Closing goes to the address without it. */
export function SidePanel({
  closeHref,
  children,
}: {
  closeHref: string;
  children: ReactNode;
}) {
  const router = useRouter();
  // The page is read again before it comes without the panel, and she should not wait for that. Opening an event in the
  // meantime ends this.
  const [isClosing, startClosing] = useTransition();
  const panel = useRef<HTMLDivElement>(null);
  return (
    <Sheet
      open={!isClosing}
      onOpenChange={(isOpen) => {
        if (isOpen) return;
        startClosing(() => {
          router.push(closeHref, { scroll: false });
        });
      }}
    >
      <SheetContent
        ref={panel}
        // Not the search box: a phone would open its keyboard.
        initialFocus={panel}
        className="w-full overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-xl"
      >
        {/* The panel covers the one of the page. */}
        <div className="flex flex-wrap items-center gap-y-2 py-2 pr-12 pl-4 text-sm">
          <SearchBox className="ml-auto w-full sm:w-64" />
        </div>
        {children}
      </SheetContent>
    </Sheet>
  );
}
