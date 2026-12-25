"use server";

import * as account from "database/account";
import type { TestAppSwitch } from "database/client";
import * as testApp from "database/test-app";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { getAccount, prisma } from "./account";
import { getReceiverUrl } from "./receiver-url";

const name = z
  .string()
  .trim()
  .min(1, "Type a name.")
  .max(80, "The name can have at most 80 characters.");
const url = z
  .url({
    protocol: /^https?$/,
    error: "Type the whole URL, starting with https://",
    // The checks below read it as a URL.
    abort: true,
  })
  .refine((text) => {
    const { username, password } = new URL(text);
    return !username && !password;
  }, "The URL can't have a user name or password in it.")
  .refine(
    (text) => !account.isOnReceiver(getReceiverUrl(), text),
    "This is a receiving URL of Catchup. Type the URL of your own app here.",
  );
const unticked = z.array(z.string());
const newSender = z.object({
  kind: z.enum(["stripe", "shopify", "github", "other"]),
  name,
  unticked,
});
const newApp = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("own_url"), name, url, unticked }),
  z.object({ kind: z.literal("test_app"), name, unticked }),
]);
// A test app has no field for its address.
const appChange = z.object({ name, url: url.optional() });
const switchPosition = z.enum(["working", "slow", "too_slow", "failing"]);
const timeZone = z.string().refine((text) => {
  try {
    return Boolean(new Intl.DateTimeFormat("en", { timeZone: text }));
  } catch {
    return false;
  }
});

/** Each form action gives back what is wrong with the form, or nothing. */
export async function addSender(form: FormData) {
  const { id: accountId } = await getAccount();
  const { data, error } = newSender.safeParse({
    ...Object.fromEntries(form),
    unticked: form.getAll("unticked"),
  });
  if (error) return firstProblem(error);
  const sender = await account.addSender(
    prisma,
    { accountId, kind: data.kind, name: data.name },
    data.unticked,
  );
  revalidatePath("/", "layout");
  redirect(`/senders/${sender.id}`);
}

export async function addApp(form: FormData) {
  const { id: accountId } = await getAccount();
  const { data, error } = newApp.safeParse({
    ...Object.fromEntries(form),
    unticked: form.getAll("unticked"),
  });
  if (error) return firstProblem(error);
  const app =
    data.kind === "own_url"
      ? await account.addApp(
          prisma,
          { accountId, name: data.name, url: data.url },
          data.unticked,
        )
      : await account.addTestApp(
          prisma,
          { accountId, name: data.name },
          testAppsUrl(),
          data.unticked,
        );
  revalidatePath("/", "layout");
  redirect(`/apps/${app.id}`);
}

export async function renameSender(senderId: string, form: FormData) {
  const { id: accountId } = await getAccount();
  const { data, error } = name.safeParse(form.get("name"));
  if (error) return firstProblem(error);
  await account.renameSender(prisma, accountId, senderId, data);
  revalidatePath("/", "layout");
}

export async function changeApp(appId: string, form: FormData) {
  const { id: accountId } = await getAccount();
  const { data, error } = appChange.safeParse(Object.fromEntries(form));
  if (error) return firstProblem(error);
  await account.changeApp(prisma, accountId, appId, data);
  revalidatePath("/", "layout");
}

export async function setTestAppSwitch(appId: string, position: TestAppSwitch) {
  const { id: accountId } = await getAccount();
  await testApp.setTestAppSwitch(
    prisma,
    accountId,
    appId,
    switchPosition.parse(position),
  );
  revalidatePath("/", "layout");
}

export async function saveTimeZone(text: string) {
  const { id: accountId } = await getAccount();
  await account.saveTimeZone(prisma, accountId, timeZone.parse(text));
}

function testAppsUrl() {
  const { TEST_APP_URL } = process.env;
  if (!TEST_APP_URL) throw new Error("TEST_APP_URL is not set");
  return TEST_APP_URL;
}

function firstProblem(error: z.ZodError) {
  return error.issues[0]?.message;
}
