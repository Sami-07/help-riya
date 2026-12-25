// A Postgres text column cannot hold a zero byte, and a save must never fail on a field we read.
export function storable(text: string) {
  return text.includes("\0") ? null : text;
}

/** Undefined when the text is not JSON. */
export function readJson(text: string | null): unknown {
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The value at a path such as `data.object.id` in something that JSON.parse gave, or undefined. */
export function at(json: unknown, path: string) {
  let value = json;
  for (const key of path.split(".")) {
    if (typeof value !== "object" || value === null) return undefined;
    value = Reflect.get(value, key);
  }
  return value;
}
