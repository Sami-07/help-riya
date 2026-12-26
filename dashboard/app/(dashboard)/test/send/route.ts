import { SampleEvent } from "database/client";
import { sendSamples } from "database/test-batch";
import { z } from "zod";
import { getAccountToSave, savePrisma } from "@/lib/account";
import { getReceiverUrl } from "@/lib/receiver-url";

const press = z.object({
  batchId: z.uuid(),
  senderId: z.uuid(),
  sample: z.enum(SampleEvent),
  count: z.literal([1, 10, 100]),
  appIds: z.array(z.uuid()),
});

/** Not a server action: Next.js runs those of a tab one at a time, so a test app's switch would wait for the whole send. */
export async function POST(request: Request) {
  if (!isFromOwnPage(request.headers))
    return new Response(null, { status: 403 });
  const { id: accountId } = await getAccountToSave();
  const { success, data } = press.safeParse(await request.json());
  if (!success) return new Response(null, { status: 400 });
  const batch = await sendSamples(
    savePrisma,
    getReceiverUrl(),
    accountId,
    data,
  );
  return new Response(null, { status: batch ? 204 : 409 });
}

/** Next.js refuses a server action that another site sends, and a route handler has to do that itself. */
function isFromOwnPage(headers: Headers) {
  const site = headers.get("Sec-Fetch-Site");
  if (site) return site === "same-origin";
  // A browser too old for that header. Next.js compares the same two for a server action.
  const host = headers.get("X-Forwarded-Host") ?? headers.get("Host");
  return URL.parse(headers.get("Origin") ?? "")?.host === host;
}
