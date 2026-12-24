// What Vercel adds on the way in: https://vercel.com/docs/headers/request-headers
const FORWARDED = [
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
];

/** Headers that our hosts added to what the sender sent. Apps do not get them. */
export function isAddedByOurHosts(name: string) {
  return FORWARDED.includes(name) || isNeverStored(name);
}

/** Some of these hold a credential of ours. `x-vercel-signature` is how Vercel signs its own webhooks. */
export function isNeverStored(name: string) {
  return (
    name === "forwarded" ||
    (name.startsWith("x-vercel-") && name !== "x-vercel-signature")
  );
}
