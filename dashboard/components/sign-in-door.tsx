"use client";

import { useAuth, useClerk } from "@clerk/nextjs";
import { useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import {
  pathAfter,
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

  // While the form itself signs in, it also opens the next page.
  if (isSignedIn && state.working !== "form")
    return <AlreadySignedIn path={path()} />;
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

function AlreadySignedIn({ path }: { path: string }) {
  useEffect(() => {
    // A full page load: it also renews a login whose token has expired, which a move inside the app does not.
    window.location.replace(path);
  }, [path]);
  return (
    <SignInCard
      title="You are signed in"
      description={
        <>
          Taking you to Catchup. If nothing happens,{" "}
          {/* Not a Link, for the same reason. */}
          <a
            href={path}
            className="text-foreground underline underline-offset-4"
          >
            open it here
          </a>
          .
        </>
      }
    />
  );
}
