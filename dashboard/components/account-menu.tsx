"use client";

import { useClerk } from "@clerk/nextjs";
import { LogOut } from "lucide-react";
import { useState, type ComponentProps, type ReactNode } from "react";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";

/** The account on a phone: the avatar alone, with the email in its menu. */
export function AccountMenu({ email }: { email: string }) {
  return (
    <SignOutMenu
      trigger={
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon"
              aria-label="Account"
              className="rounded-full md:hidden"
            />
          }
        >
          <AccountAvatar email={email} />
        </DropdownMenuTrigger>
      }
      label={
        <DropdownMenuLabel className="wrap-anywhere" title={email}>
          {email}
        </DropdownMenuLabel>
      }
    />
  );
}

/** The account on a wide screen: the avatar and the email, with a menu behind the icon. */
export function AccountBlock({ email }: { email: string }) {
  return (
    <div className="hidden items-center gap-2 border-t pt-3 pl-2 md:flex">
      <AccountAvatar email={email} />
      <p
        className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
        title={email}
      >
        {email}
      </p>
      <SignOutMenu
        side="top"
        trigger={
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Sign out menu"
                title="Sign out menu"
                className="text-muted-foreground"
              />
            }
          >
            <LogOut aria-hidden />
          </DropdownMenuTrigger>
        }
      />
    </div>
  );
}

function AccountAvatar({ email }: { email: string }) {
  return (
    <Avatar aria-hidden>
      <AvatarFallback>{email.charAt(0).toUpperCase()}</AvatarFallback>
    </Avatar>
  );
}

function SignOutMenu({
  trigger,
  label,
  side,
}: {
  trigger: ReactNode;
  label?: ReactNode;
  side?: ComponentProps<typeof DropdownMenuContent>["side"];
}) {
  const { signOut } = useClerk();
  // Not a transition: signOut waits for its own navigation, which React would hold back until the transition ends.
  const [isWorking, setIsWorking] = useState(false);
  return (
    <DropdownMenu>
      {trigger}
      <DropdownMenuContent
        side={side}
        align="end"
        className="w-auto max-w-64 min-w-40"
      >
        <DropdownMenuGroup>
          {label}
          <DropdownMenuItem
            closeOnClick={false}
            disabled={isWorking}
            onClick={() => {
              setIsWorking(true);
              signOut({ redirectUrl: "/sign-in" }).catch(() => {
                setIsWorking(false);
              });
            }}
          >
            {isWorking && <Spinner aria-hidden />}
            {isWorking ? "Signing out" : "Sign out"}
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
