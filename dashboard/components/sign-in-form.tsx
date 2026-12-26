"use client";

import { useSignIn } from "@clerk/nextjs";
import { signInWithPassword, type SignIn } from "@/lib/sign-in-flows";
import { AuthForm } from "./auth-form";
import { SignInCard } from "./sign-in-card";
import { SignInDoor, type ScreenProps } from "./sign-in-door";
import { SignInLink } from "./sign-in-link";

export function SignInForm({ redirectUrl }: { redirectUrl?: string }) {
  const { signIn } = useSignIn();
  return (
    <SignInDoor after="sign-in" redirectUrl={redirectUrl}>
      {(screen) => <SignInScreen signIn={signIn} {...screen} />}
    </SignInDoor>
  );
}

export function SignInScreen({
  signIn,
  isLoaded,
  state,
  show,
  enter,
  redirectUrl,
}: ScreenProps & { signIn: SignIn }) {
  return (
    <SignInCard
      title="Sign in"
      footer={
        <div className="space-y-2">
          <p>
            <SignInLink
              href="/sign-in/forgot-password"
              redirectUrl={redirectUrl}
            >
              Forgot password?
            </SignInLink>
          </p>
          <p>
            No account yet?{" "}
            <SignInLink href="/sign-up" redirectUrl={redirectUrl}>
              Sign up
            </SignInLink>
          </p>
        </div>
      }
    >
      <AuthForm
        fields={[
          {
            name: "identifier",
            label: "Email",
            type: "email",
            autoComplete: "email",
          },
          {
            name: "password",
            label: "Password",
            type: "password",
            autoComplete: "current-password",
          },
        ]}
        button="Sign in"
        workingText="Signing in"
        isLoaded={isLoaded}
        state={state}
        onSubmit={(read) =>
          signInWithPassword(
            signIn,
            read("identifier"),
            read("password"),
            show,
            enter,
          )
        }
      />
    </SignInCard>
  );
}
