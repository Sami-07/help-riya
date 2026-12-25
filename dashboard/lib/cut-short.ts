// The rule before the fix, moved out of the component: only lines are counted.
export function cutShort(text: string) {
  const lines = text.split("\n");
  return {
    lines: lines.length,
    shown: lines.slice(0, 24).join("\n"),
    isCutInLine: false,
  };
}
