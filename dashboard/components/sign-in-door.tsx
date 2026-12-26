"use client";

import { useAuth, useClerk } from "@clerk/nextjs";
import { useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { buttonVariants } from "@/components/ui/button";
import {
  pathAfter,
  sendOn,
  START,
  type Enter,
  type FormState,
  type Show,
} from "@/lib/sign-in-flows";
import { SignInCard } from "./sign-in-card";

export type ScreenProps = {
  isLoaded: boolean;
  state: FormState;
  show: Show;
  enter: Enter;
  /** The page first asked for, as the address has it. */
  redirectUrl?: string;
};

/** Holds what the three forms have in common, and shows a form only to someone who can use it. */
export function SignInDoor({
  after,
  redirectUrl,
  children,
}: {
  after: "sign-in" | "sign-up";
  redirectUrl?: string;
  children: (screen: ScreenProps) => ReactNode;
}) {
  const { isLoaded, isSignedIn } = useAuth();
  const clerk = useClerk();
  const router = useRouter();
  const [state, setState] = useState(START);
  const path = () => pathAfter(clerk, after, redirectUrl);

  if (isSignedIn)
    return (
      // A form that signed them in has also opened the next page.
      <AlreadySignedIn path={path()} isOnTheWay={state.working === "form"} />
    );
  if (clerk.status === "error")
    return (
      <SignInCard
        title={after === "sign-in" ? "Sign in" : "Sign up"}
        description="This form could not be loaded. Check your connection and reload the page."
      />
    );
  return children({
    isLoaded,
    state,
    show: (change) => {
      setState((last) => ({ ...last, ...change }));
    },
    enter: {
      path,
      push: (to) => {
        router.push(to);
      },
    },
    redirectUrl,
  });
}

/** Usable from the start, because the server may send them back here. */
function AlreadySignedIn({
  path,
  isOnTheWay,
}: {
  path: string;
  isOnTheWay: boolean;
}) {
  const router = useRouter();
  useEffect(() => {
    if (isOnTheWay) return;
    sendOn(path, (to) => {
      router.replace(to);
    });
  }, [path, isOnTheWay, router]);
  return (
    <SignInCard
      title="You are signed in"
      description="If Catchup does not open by itself, use this button."
    >
      {/* Not a Link: a full page load also renews a login that the server cannot see. */}
      <a
        href={path}
        className={buttonVariants({ size: "lg", className: "w-full" })}
      >
        Open Catchup
      </a>
    </SignInCard>
  );
}
