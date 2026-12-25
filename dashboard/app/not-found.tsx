import Link from "next/link";
import { buttonVariants } from "@/components/ui/button";

export default function NotFound() {
  return (
    <main className="mx-auto max-w-xl px-5 py-20">
      <h1 className="mb-6 text-3xl font-semibold tracking-tight">
        There is no such page.
      </h1>
      <Link href="/" className={buttonVariants({ size: "lg" })}>
        Go to Home
      </Link>
    </main>
  );
}
