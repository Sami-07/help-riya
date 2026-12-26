"use client";

import { useSignUp } from "@clerk/nextjs";
import {
  finishSignUp,
  sendNewCode,
  startSignUp,
  type SignUp,
} from "@/lib/sign-in-flows";
import { AuthForm } from "./auth-form";
import { EmailedCodeForm } from "./emailed-code-form";
import { SignInCard } from "./sign-in-card";
import { SignInDoor, type ScreenProps } from "./sign-in-door";
import { SignInLink } from "./sign-in-link";

export function SignUpForm({ redirectUrl }: { redirectUrl?: string }) {
  const { signUp } = useSignUp();
  return (
    <SignInDoor after="sign-up" redirectUrl={redirectUrl}>
      {(screen) => <SignUpScreen signUp={signUp} {...screen} />}
    </SignInDoor>
  );
}

export function SignUpScreen({
  signUp,
  isLoaded,
  state,
  show,
  enter,
  redirectUrl,
}: ScreenProps & { signUp: SignUp }) {
  const isCodeSent = state.step === "code";
  return (
    <SignInCard
      title={isCodeSent ? "Check your email" : "Sign up"}
      description={isCodeSent && `We sent a code to ${state.email}.`}
      footer={
        <p>
          Already have an account?{" "}
          <SignInLink href="/sign-in" redirectUrl={redirectUrl}>
            Sign in
          </SignInLink>
        </p>
      }
    >
      {isCodeSent && (
        <EmailedCodeForm
          isLoaded={isLoaded}
          state={state}
          onCode={(code) => finishSignUp(signUp, code, show, enter)}
          onNewCode={() =>
            sendNewCode(() => signUp.verifications.sendEmailCode(), show)
          }
          onOtherEmail={() => {
            show({ step: "start", problems: [] });
          }}
        />
      )}
      {/* Only hidden, so that whoever corrects the email finds both fields as they were. */}
      <div hidden={isCodeSent}>
        <AuthForm
          fields={[
            {
              name: "email_address",
              label: "Email",
              type: "email",
              autoComplete: "email",
            },
            {
              name: "password",
              label: "Password",
              type: "password",
              autoComplete: "new-password",
              hint: "At least 8 characters.",
            },
          ]}
          button="Sign up"
          workingText="Signing up"
          isLoaded={isLoaded}
          state={state}
          onSubmit={(read) =>
            startSignUp(
              signUp,
              read("email_address"),
              read("password"),
              show,
              enter,
            )
          }
        >
          {/* Clerk's older bot check draws itself here: https://clerk.com/docs/guides/secure/legacy-bot-protection */}
          <div id="clerk-captcha" />
        </AuthForm>
      </div>
    </SignInCard>
  );
}
