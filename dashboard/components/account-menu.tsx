"use client";

import { useClerk } from "@clerk/nextjs";
import { useState } from "react";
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

export function AccountMenu({ email }: { email: string }) {
  const { signOut } = useClerk();
  // Not a transition: signOut waits for its own navigation, which React would hold back until the transition ends.
  const [isWorking, setIsWorking] = useState(false);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            aria-label="Account"
            className="rounded-full"
          />
        }
      >
        <Avatar>
          <AvatarFallback>{email.charAt(0).toUpperCase()}</AvatarFallback>
        </Avatar>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-auto max-w-64 min-w-40">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="wrap-anywhere">
            {email}
          </DropdownMenuLabel>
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
