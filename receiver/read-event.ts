import type { SenderKind } from "database/client";
import { readText } from "database/event-text";
import { at, readJson, storable } from "database/json";

const emailFields = {
  stripe: [
    "data.object.receipt_email",
    "data.object.billing_details.email",
    "data.object.customer_details.email",
    "data.object.customer_email",
  ],
  shopify: ["email", "contact_email", "customer.email"],
  github: [],
  other: [],
};

export function readEvent(
  kind: SenderKind,
  headers: Headers,
  body: Uint8Array,
) {
  const bodyText = readText(kind, headers.get("Content-Type"), body);
  const json = readJson(bodyText);
  if (json === undefined)
    return { bodyText, type: null, senderEventId: null, customerEmail: null };

  const customerEmail =
    emailFields[kind]
      .map((path) => filled(at(json, path)))
      .find((email) => email !== null)
      ?.toLowerCase() ?? null;

  switch (kind) {
    case "stripe":
      return {
        bodyText,
        type: filled(at(json, "type")),
        senderEventId: filled(at(json, "id")),
        customerEmail,
      };
    case "shopify":
      return {
        bodyText,
        type: filled(headers.get("X-Shopify-Topic")),
        senderEventId: filled(headers.get("X-Shopify-Webhook-Id")),
        customerEmail,
      };
    case "github":
      return {
        bodyText,
        type: filled(headers.get("X-GitHub-Event")),
        senderEventId: filled(headers.get("X-GitHub-Delivery")),
        customerEmail,
      };
    case "other":
      return { bodyText, type: null, senderEventId: null, customerEmail };
  }
}

/** The repository a GitHub event is about, and the merge, if the event is one. */
export function readRepository({
  bodyText,
  type,
  senderEventId,
}: ReturnType<typeof readEvent>) {
  const json = readJson(bodyText);
  const fullName = short(at(json, "repository.full_name"));
  const mainBranch = short(at(json, "repository.default_branch"));
  const githubId = at(json, "repository.id");
  if (!fullName || !mainBranch || !isWhole(githubId)) return null;

  const author = short(at(json, "pusher.name"));
  const isMerge =
    type === "push" &&
    at(json, "ref") === `refs/heads/${mainBranch}` &&
    at(json, "deleted") !== true;
  if (!isMerge || !author)
    return { githubId, fullName, mainBranch, merge: null };
  const message = filled(at(json, "head_commit.message")) ?? "";
  return {
    githubId,
    fullName,
    mainBranch,
    merge: {
      author,
      message,
      githubDeliveryId: short(senderEventId),
    },
  };
}

const isWhole = (value: unknown): value is number =>
  Number.isSafeInteger(value);

function filled(value: unknown) {
  return typeof value === "string" && value !== "" ? storable(value) : null;
}

// GitHub's names and IDs are far shorter, and an index of Postgres refuses a text of a few thousand characters.
function short(value: unknown) {
  const text = filled(value);
  return text !== null && text.length <= 255 ? text : null;
}
