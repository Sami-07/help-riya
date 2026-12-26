"use client";

import { useSignIn } from "@clerk/nextjs";
import {
  checkResetCode,
  finishReset,
  sendNewCode,
  startReset,
  type SignIn,
} from "@/lib/sign-in-flows";
import { AuthForm } from "./auth-form";
import { EmailedCodeForm } from "./emailed-code-form";
import { SignInCard } from "./sign-in-card";
import { SignInDoor, type ScreenProps } from "./sign-in-door";
import { SignInLink } from "./sign-in-link";

export function ForgotPasswordForm({ redirectUrl }: { redirectUrl?: string }) {
  const { signIn } = useSignIn();
  return (
    <SignInDoor after="sign-in" redirectUrl={redirectUrl}>
      {(screen) => <ForgotPasswordScreen signIn={signIn} {...screen} />}
    </SignInDoor>
  );
}

export function ForgotPasswordScreen({
  signIn,
  isLoaded,
  state,
  show,
  enter,
  redirectUrl,
}: ScreenProps & { signIn: SignIn }) {
  const footer = (
    <p>
      <SignInLink href="/sign-in" redirectUrl={redirectUrl}>
        Back to sign in
      </SignInLink>
    </p>
  );
  if (state.step === "code")
    return (
      <SignInCard
        title="Check your email"
        description={`We sent a code to ${state.email}.`}
        footer={footer}
      >
        <EmailedCodeForm
          isLoaded={isLoaded}
          state={state}
          onCode={(code) => checkResetCode(signIn, code, show)}
          onNewCode={() =>
            sendNewCode(() => signIn.resetPasswordEmailCode.sendCode(), show)
          }
          onOtherEmail={() => {
            show({ step: "start", problems: [] });
          }}
        />
      </SignInCard>
    );
  if (state.step === "new password")
    return (
      <SignInCard
        title="Set a new password"
        description="This signs you in here and signs you out everywhere else."
        footer={footer}
      >
        <AuthForm
          key="new password"
          fields={[
            {
              name: "password",
              label: "New password",
              type: "password",
              autoComplete: "new-password",
              autoFocus: true,
              hint: "At least 8 characters.",
            },
          ]}
          button="Save and sign in"
          workingText="Saving"
          isLoaded={isLoaded}
          state={state}
          onSubmit={(read) =>
            finishReset(signIn, read("password"), show, enter)
          }
        />
      </SignInCard>
    );
  return (
    <SignInCard
      title="Forgot password"
      description="We email you a code. With it you can set a new password."
      footer={footer}
    >
      <AuthForm
        key="start"
        fields={[
          {
            name: "identifier",
            label: "Email",
            type: "email",
            autoComplete: "email",
            defaultValue: state.email,
          },
        ]}
        button="Email me a code"
        workingText="Sending a code"
        isLoaded={isLoaded}
        state={state}
        onSubmit={(read) => startReset(signIn, read("identifier"), show)}
      />
    </SignInCard>
  );
}
