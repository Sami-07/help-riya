import { SignUp } from "@clerk/nextjs";
import { Logo } from "@/components/logo";
import { PageLoading } from "@/components/page-loading";

export default function Page() {
  return (
    <main className="flex min-h-screen flex-col items-center gap-8 px-4 py-16">
      <Logo />
      <SignUp fallback={<PageLoading />} />
    </main>
  );
}
