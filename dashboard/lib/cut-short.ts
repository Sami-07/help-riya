export const LINES_SHOWN = 24;
const CHARACTERS_OF_LINE_SHOWN = 2_000;

/** The first 24 lines of a payload. A line that is very long on its own is cut as well. */
export function cutShort(text: string) {
  const lines = text.split("\n");
  const start = lines.slice(0, LINES_SHOWN);
  return {
    lines: lines.length,
    shown: start
      .map((line) =>
        // A sign of two halves, such as an emoji, stays whole or goes.
        line.slice(0, CHARACTERS_OF_LINE_SHOWN).replace(/[\uD800-\uDBFF]$/, ""),
      )
      .join("\n"),
    isCutInLine: start.some((line) => line.length > CHARACTERS_OF_LINE_SHOWN),
  };
}
