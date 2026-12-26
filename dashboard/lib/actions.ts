"use server";

import * as account from "database/account";
import { findUrlProblem } from "database/app-url";
import type { TestAppSwitch } from "database/client";
import * as controls from "database/controls";
import { SlowSearch } from "database/events";
import * as merge from "database/merge";
import { NameTaken } from "database/name-taken";
import * as resend from "database/resend";
import * as testApp from "database/test-app";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import {
  getAccountToSave as getAccount,
  prismaFor,
  queue,
  savePrisma as prisma,
} from "./account";
import { getReceiverUrl } from "./receiver-url";

const name = z
  .string()
  .trim()
  .min(1, "Type a name.")
  .max(80, "The name can have at most 80 characters.");
const url = z
  .string()
  .trim()
  .superRefine((text, context) => {
    const problem = findUrlProblem(text, getReceiverUrl());
    if (problem) context.addIssue(problem);
  });
const senderIds = z.array(z.string());
const newSender = z.object({
  kind: z.enum(["stripe", "shopify", "github", "other"]),
  name,
  unticked: senderIds,
});
const newApp = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("own_url"), name, url, unticked: senderIds }),
  z.object({ kind: z.literal("test_app"), name, unticked: senderIds }),
]);
const appChange = z.object({
  name,
  // A test app has no field for its address.
  url: url.optional(),
});
const switchPosition = z.enum([
  "working",
  "slow",
  "too_slow",
  "failing",
  "rate_limited",
]);
const timeZone = z.string().refine((text) => {
  try {
    return Boolean(new Intl.DateTimeFormat("en", { timeZone: text }));
  } catch {
    return false;
  }
});
// Strict: a filter that is dropped here would re-send events that she did not select.
const selection = z.strictObject({
  filters: z.strictObject({
    state: z.enum(["stuck", "waiting", "delivered", "not_sent"]).optional(),
    appId: z.uuid().optional(),
    senderId: z.uuid().optional(),
    testBatchId: z.uuid().optional(),
    olderThan: z.object({ id: z.uuid(), receivedAt: z.date() }).optional(),
    outageId: z.uuid().optional(),
    search: z.string().optional(),
  }),
  eventIds: z.array(z.uuid()).optional(),
  exceptIds: z.array(z.uuid()).optional(),
  toAppId: z.uuid().optional(),
});

/** Each form action gives back what is wrong with the form, or nothing. A taken name is told beside the name. */
export async function addSender(form: FormData) {
  const { id: accountId } = await getAccount();
  const { data, error } = newSender.safeParse({
    ...Object.fromEntries(form),
    unticked: form.getAll("unticked"),
  });
  if (error) return firstProblem(error);
  const sender = await account
    .addSender(
      prisma,
      { accountId, kind: data.kind, name: data.name },
      data.unticked,
    )
    .catch(toNameProblem);
  if ("nameProblem" in sender) return sender;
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
  const app = await (
    data.kind === "own_url"
      ? account.addApp(
          prisma,
          { accountId, name: data.name, url: data.url },
          data.unticked,
        )
      : account.addTestApp(
          prisma,
          { accountId, name: data.name },
          testAppsUrl(),
          data.unticked,
        )
  ).catch(toNameProblem);
  if ("nameProblem" in app) return app;
  revalidatePath("/", "layout");
  redirect(`/apps/${app.id}`);
}

export async function setUpTest() {
  const { id: accountId } = await getAccount();
  await account.setUpTest(prisma, accountId, testAppsUrl());
  revalidatePath("/", "layout");
  redirect("/test");
}

export async function renameSender(senderId: string, form: FormData) {
  const { id: accountId } = await getAccount();
  const { data, error } = name.safeParse(form.get("name"));
  if (error) return firstProblem(error);
  const taken = await account
    .renameSender(prisma, accountId, senderId, data)
    .catch(toNameProblem);
  if (taken) return taken;
  revalidatePath("/", "layout");
}

export async function changeApp(appId: string, form: FormData) {
  const { id: accountId } = await getAccount();
  const { data, error } = appChange.safeParse(Object.fromEntries(form));
  if (error) return firstProblem(error);
  const taken = await controls
    .updateApp(prisma, accountId, appId, data)
    .catch(toNameProblem);
  if (taken) return taken;
  for (const senderId of senderIds.parse(form.getAll("unticked")))
    await controls.turnRouteOff(prisma, queue, accountId, appId, senderId);
  for (const senderId of senderIds.parse(form.getAll("ticked")))
    await controls.turnRouteOn(prisma, queue, accountId, appId, senderId);
  revalidatePath("/", "layout");
}

export async function changeWait(appId: string, minutes: number) {
  const { id: accountId } = await getAccount();
  await controls.updateApp(prisma, accountId, appId, {
    minutesBeforeFailingMessage: z.number().parse(minutes),
  });
  revalidatePath("/", "layout");
}

/** Tells which repository holds the code of the app, or that none does. */
export async function linkApp(appId: string, repositoryId: string | null) {
  const { id: accountId } = await getAccount();
  if (repositoryId === null)
    await merge.unlinkRepository(prisma, accountId, appId);
  else
    await merge.linkRepository(
      prisma,
      accountId,
      appId,
      z.uuid().parse(repositoryId),
    );
  revalidatePath("/", "layout");
}

export async function pauseApp(appId: string) {
  const { id: accountId } = await getAccount();
  await controls.pauseApp(prisma, queue, accountId, appId);
  revalidatePath("/", "layout");
}

export async function resumeApp(appId: string) {
  const { id: accountId } = await getAccount();
  await controls.resumeApp(prisma, queue, accountId, appId);
  revalidatePath("/", "layout");
}

export async function tryAppNow(appId: string) {
  const { id: accountId } = await getAccount();
  await controls.tryAppNow(prisma, queue, accountId, appId);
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

export async function setTestAppWait(appId: string, seconds: number) {
  const { id: accountId } = await getAccount();
  await testApp.setTestAppWait(
    prisma,
    accountId,
    appId,
    z.number().parse(seconds),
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

/** What the question before a re-send says, or in words why there is none. */
export async function countResendable(selected: resend.Selection) {
  const { id: accountId } = await getAccount();
  const asked = selection.parse(selected);
  try {
    return await resend.countResendable(
      prismaFor(asked.filters),
      accountId,
      asked,
    );
  } catch (error) {
    if (error instanceof SlowSearch) return error.message;
    throw error;
  }
}

/** For ticked events that the browser does not have, as after "Select all". */
export async function countTicked(selected: resend.Selection) {
  const { id: accountId } = await getAccount();
  const asked = selection.parse(selected);
  try {
    return await resend.countTicked(prismaFor(asked.filters), accountId, asked);
  } catch (error) {
    if (error instanceof SlowSearch) return error.message;
    throw error;
  }
}

/** The press after the question. */
export async function resendCounted(questionId: string) {
  const { id: accountId } = await getAccount();
  const resent = await resend.resendCounted(
    prisma,
    queue,
    accountId,
    z.uuid().parse(questionId),
  );
  revalidatePath("/", "layout");
  return resent;
}

export async function cancelResend(questionId: string) {
  const { id: accountId } = await getAccount();
  await resend.cancelResend(prisma, accountId, z.uuid().parse(questionId));
}

/** Whether it was re-sent. */
export async function resendDelivery(deliveryId: string) {
  const { id: accountId } = await getAccount();
  const resent = await resend.resendDeliveries(prisma, queue, accountId, [
    z.uuid().parse(deliveryId),
  ]);
  revalidatePath("/", "layout");
  return resent === 1;
}

function toNameProblem(error: unknown) {
  if (error instanceof NameTaken) return { nameProblem: error.message };
  throw error;
}

function firstProblem(error: z.ZodError) {
  return error.issues[0]?.message;
}
