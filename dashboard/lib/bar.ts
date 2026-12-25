type Stretch = { kind: string; startedAt: Date; endedAt: Date | null };

/**
 * The bar cut into pieces from left to right: each stretch, the oldest first, and the time before, between and after them.
 * Two stretches with no time between them touch, unless they are of one kind and would look like one. A run of stretches
 * that touch is one group with the time after them, so that a mark wider than its time takes the rest from there only.
 */
export function cutBar<Part extends Stretch>(
  parts: Part[],
  { from, to }: { from: Date; to: Date },
) {
  let at = from.getTime();
  const groups: { ms: number; part: Part | null }[][] = [];
  let isNewGroup = true;
  const cutAt = (time: number, part: Part | null) => {
    const end = Math.min(to.getTime(), Math.max(at, time));
    if (isNewGroup) groups.push([]);
    groups.at(-1)?.push({ ms: end - at, part });
    isNewGroup = part === null;
    at = end;
  };
  for (const [index, part] of parts.entries()) {
    if (part.startedAt.getTime() > at || parts[index - 1]?.kind === part.kind)
      cutAt(part.startedAt.getTime(), null);
    cutAt((part.endedAt ?? to).getTime(), part);
  }
  if (to.getTime() > at) cutAt(to.getTime(), null);
  return groups;
}
