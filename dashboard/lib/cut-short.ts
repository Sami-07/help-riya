export const LINES_SHOWN = 24;
// About as much as that many lines of the panel hold.
const CHARACTERS_SHOWN = 2_000;

/** The start of a long payload. A text can also be long in one line. */
export function cutShort(text: string) {
  const lines = text.split("\n");
  const start = lines.slice(0, LINES_SHOWN).join("\n");
  return {
    lines: lines.length,
    // A sign of two halves, such as an emoji, stays whole or goes.
    shown: start.slice(0, CHARACTERS_SHOWN).replace(/[\uD800-\uDBFF]$/, ""),
    isCutInLine: start.length > CHARACTERS_SHOWN,
  };
}
