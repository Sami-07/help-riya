import { notFound } from "next/navigation";
import { Logo } from "@/components/logo";
import { SignUpForm } from "@/components/sign-up-form";

export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ "sign-up"?: string[] }>;
  searchParams: Promise<{ redirect_url?: string | string[] }>;
}) {
  if ((await params)["sign-up"]) notFound();
  const { redirect_url } = await searchParams;
  return (
    <main className="flex min-h-screen flex-col items-center gap-8 px-4 py-16">
      <Logo />
      <SignUpForm redirectUrl={[redirect_url].flat()[0]} />
    </main>
  );
}
