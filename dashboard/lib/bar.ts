type Stretch = { startedAt: Date; endedAt: Date | null };

/** The bar cut into pieces from left to right: each stretch, the oldest first, and the time before, between and after them. */
export function cutBar<Part extends Stretch>(
  parts: Part[],
  { from, to }: { from: Date; to: Date },
) {
  let at = from.getTime();
  const pieces: { ms: number; part: Part | null }[] = [];
  const cutAt = (time: number, part: Part | null) => {
    const end = Math.min(to.getTime(), Math.max(at, time));
    pieces.push({ ms: end - at, part });
    at = end;
  };
  for (const part of parts) {
    cutAt(part.startedAt.getTime(), null);
    cutAt((part.endedAt ?? to).getTime(), part);
  }
  cutAt(to.getTime(), null);
  return pieces;
}
