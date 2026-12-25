"use client";

import { useClerk } from "@clerk/nextjs";
import { useTransition } from "react";
import { WorkingButton } from "./working-button";

export function SignOutButton() {
  const { signOut } = useClerk();
  const [isWorking, startWorking] = useTransition();
  return (
    <WorkingButton
      variant="outline"
      size="sm"
      isWorking={isWorking}
      workingText="Signing out"
      onClick={() => {
        startWorking(() => signOut({ redirectUrl: "/sign-in" }));
      }}
    >
      Sign out
    </WorkingButton>
  );
}
