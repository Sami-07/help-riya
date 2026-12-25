"use client";

import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import { Sheet, SheetContent } from "@/components/ui/sheet";

/** Opens from the right for as long as the address names what it shows. Closing goes to the address without it. */
export function SidePanel({
  id,
  closeHref,
  children,
}: {
  id: string;
  closeHref: string;
  children: ReactNode;
}) {
  const router = useRouter();
  // The page is read again before it comes without the panel, and she should not wait for that.
  const [closedId, setClosedId] = useState<string>();
  return (
    <Sheet
      open={id !== closedId}
      onOpenChange={(isOpen) => {
        if (isOpen) return;
        setClosedId(id);
        router.push(closeHref, { scroll: false });
      }}
    >
      <SheetContent className="w-full overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-xl">
        {children}
      </SheetContent>
    </Sheet>
  );
}
