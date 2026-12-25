"use client";

import { useClerk } from "@clerk/nextjs";
import { useState } from "react";
import { WorkingButton } from "./working-button";

export function SignOutButton() {
  const { signOut } = useClerk();
  // Not a transition: signOut waits for its own navigation, which React would hold back until the transition ends.
  const [isWorking, setIsWorking] = useState(false);
  return (
    <WorkingButton
      variant="outline"
      size="sm"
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
  );
}
