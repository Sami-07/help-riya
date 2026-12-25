export function getReceiverUrl() {
  const { RECEIVER_URL } = process.env;
  if (!RECEIVER_URL) throw new Error("RECEIVER_URL is not set");
  return RECEIVER_URL;
}
