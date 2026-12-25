/** The value at a path such as `data.object.id` in something that JSON.parse gave, or undefined. */
export function at(json: unknown, path: string) {
  let value = json;
  for (const key of path.split(".")) {
    if (typeof value !== "object" || value === null) return undefined;
    value = Reflect.get(value, key);
  }
  return value;
}
