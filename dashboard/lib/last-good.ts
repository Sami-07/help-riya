export type Read<Good> = { good: Good; address?: string };

/** What to show once a page was read, or could not be. Null is the error page. */
export function whatToShow<Good, Words>({
  good,
  last,
  address,
  words,
}: {
  /** What was read just now. Without it the read failed. */
  good?: Good;
  /** The last good read, of any address. */
  last?: Read<Good>;
  address?: string;
  /** What to say when this address was never read. */
  words?: Words;
}) {
  if (good) return { good, isOfThisAddress: true };
  if (last && last.address === address)
    return { good: last.good, isOfThisAddress: true };
  if (words) return { words };
  return last ? { good: last.good, isOfThisAddress: false } : null;
}
