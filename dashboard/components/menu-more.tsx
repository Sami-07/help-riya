"use client";

import { ChevronDown } from "lucide-react";
import { cn } from "cn";
import { usePathname } from "next/navigation";
import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { onPage } from "@/lib/menu";

/** On a phone the apps and senders open below the menu, and close again on the next page. */
export function MenuMore({ children }: { children: ReactNode }) {
  const page = usePathname();
  const [saved, setMenu] = useState({ page, isOpen: false });
  const menu = onPage(saved, page);
  if (menu !== saved) setMenu(menu);
  const { isOpen } = menu;
  return (
    <>
      <Button
        variant="ghost"
        aria-expanded={isOpen}
        aria-controls="menu-more"
        className="ml-auto px-2 md:hidden"
        onClick={() => {
          setMenu({ page, isOpen: !isOpen });
        }}
      >
        More
        <ChevronDown aria-hidden className={cn(isOpen && "rotate-180")} />
      </Button>
      <div
        id="menu-more"
        className={cn(
          "flex w-full flex-col gap-1 md:contents",
          !isOpen && "max-md:hidden",
        )}
      >
        {children}
      </div>
    </>
  );
}
