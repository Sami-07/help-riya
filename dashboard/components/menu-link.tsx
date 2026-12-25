"use client";

import { cn } from "cn";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ComponentProps } from "react";

export function MenuLink({
  href,
  className,
  ...props
}: ComponentProps<typeof Link> & { href: string }) {
  const isOpen = usePathname() === href;
  return (
    <Link
      href={href}
      aria-current={isOpen ? "page" : undefined}
      className={cn(
        "rounded-md px-2 py-1.5 hover:bg-muted",
        isOpen && "bg-muted font-medium",
        className,
      )}
      {...props}
    />
  );
}
