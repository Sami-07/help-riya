import { notFound } from "next/navigation";
import { ForgotPasswordForm } from "@/components/forgot-password-form";
import { Logo } from "@/components/logo";
import { SignInForm } from "@/components/sign-in-form";

export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ "sign-in"?: string[] }>;
  searchParams: Promise<{ redirect_url?: string | string[] }>;
}) {
  const path = (await params)["sign-in"]?.join("/");
  const { redirect_url } = await searchParams;
  const redirectUrl = [redirect_url].flat()[0];
  if (path && path !== "forgot-password") notFound();
  return (
    <main className="flex min-h-screen flex-col items-center gap-8 px-4 py-16">
      <Logo />
      {path ? (
        <ForgotPasswordForm redirectUrl={redirectUrl} />
      ) : (
        <SignInForm redirectUrl={redirectUrl} />
      )}
    </main>
  );
}
