/**
 * What is wrong with a URL that the owner typed for an app, in words for the screen, or null. The worker refuses private
 * addresses. `receiverUrl` is ours: as an app's URL it would send each event back to us.
 */
export function findUrlProblem(url: string, receiverUrl?: string) {
  const parsed = URL.parse(url);
  if (!parsed || !["http:", "https:"].includes(parsed.protocol))
    return "Type the whole URL, starting with https://";
  if (parsed.username || parsed.password)
    return "The URL can't have a user name or password in it.";
  if (receiverUrl && parsed.host === new URL(receiverUrl).host)
    return "This is a receiving URL of Catchup. Type the URL of your own app here.";
  return null;
}

export function assertUrl(url: string) {
  const problem = findUrlProblem(url);
  if (problem) throw new Error(problem);
}
