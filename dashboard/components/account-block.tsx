"use client";

import { useClerk } from "@clerk/nextjs";
import { useState } from "react";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { WorkingButton } from "./working-button";

export function AccountBlock({ email }: { email: string }) {
  const { signOut } = useClerk();
  // Not a transition: signOut waits for its own navigation, which React would hold back until the transition ends.
  const [isWorking, setIsWorking] = useState(false);
  return (
    <div className="flex items-center gap-2 px-2 md:flex-wrap md:border-t md:pt-3">
      <Avatar aria-hidden>
        <AvatarFallback>{email.charAt(0).toUpperCase()}</AvatarFallback>
      </Avatar>
      <p
        className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
        title={email}
      >
        {email}
      </p>
      <WorkingButton
        variant="outline"
        size="sm"
        className="md:w-full"
        isWorking={isWorking}
        workingText="Signing out"
        onClick={() => {
          setIsWorking(true);
          signOut({ redirectUrl: "/sign-in" }).catch(() => {
            setIsWorking(false);
          });
        }}
      >
        Sign out
      </WorkingButton>
    </div>
  );
}
