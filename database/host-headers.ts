// What Vercel adds on the way in: https://vercel.com/docs/headers/request-headers
const FORWARDED = [
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  // Not on that page. Seen on a live event whose sender did not send it.
  "x-invocation-id",
];

/** Ours, on each request of the Send button: the test batch that the sample event belongs to. */
export const TEST_BATCH_HEADER = "catchup-test-batch";

/** Headers that we or our hosts added to what the sender sent. Apps do not get them. */
export function isAddedByOurHosts(name: string) {
  return (
    FORWARDED.includes(name) ||
    name === TEST_BATCH_HEADER ||
    isNeverStored(name)
  );
}

/** Some of these hold a credential of ours. `x-vercel-signature` is how Vercel signs its own webhooks. */
export function isNeverStored(name: string) {
  return (
    name === "forwarded" ||
    (name.startsWith("x-vercel-") && name !== "x-vercel-signature")
  );
}
