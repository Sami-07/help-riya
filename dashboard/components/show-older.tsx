import Link from "next/link";
import { z } from "zod";
import { LinkSpinner } from "@/components/link-spinner";
import { buttonVariants } from "@/components/ui/button";

const AT_A_TIME = 100;

export type ShowParams = Promise<{ show?: string | string[] }>;

// Whatever cannot be read in the address is left out.
const shown = z.coerce
  .number()
  .int()
  .positive()
  .max(1_000_000)
  .catch(AT_A_TIME);

/** How many rows of a list the address of the page asks for. */
export const readShown = async (searchParams: ShowParams) =>
  shown.parse((await searchParams).show);

export function ShowOlder({
  href,
  shown,
  total,
}: {
  href: string;
  shown: number;
  total: number;
}) {
  const left = total - shown;
  if (left <= 0) return null;
  return (
    <Link
      href={`${href}?show=${String(shown + AT_A_TIME)}`}
      prefetch={false}
      scroll={false}
      className={buttonVariants({ variant: "outline" })}
    >
      {left > AT_A_TIME
        ? `Show ${String(AT_A_TIME)} older of the ${left.toLocaleString("en-IN")} left`
        : `Show the ${String(left)} older`}
      <LinkSpinner />
    </Link>
  );
}
