import type { SenderKind } from "./generated/client.ts";
import { at, readJson } from "./json.ts";

// The list is read every few seconds, so a large body is left where it is and its event is named by its type, here and in
// the panel.
export const LARGEST_BODY_NAMED = 20_000;

/** What an event says in plain words, where that is cheap to read. Otherwise its type. */
export function titleOf(
  sender: { kind: SenderKind },
  type: string | null,
  bodyText: string | null,
) {
  if (type === null || bodyText === null) return type;
  const body = readJson(bodyText);
  switch (`${sender.kind} ${type}`) {
    case "stripe payment_intent.succeeded":
      return `Payment${of(money(body, "amount_received"))} succeeded`;
    case "stripe checkout.session.completed":
      return `Checkout${of(money(body, "amount_total"))} completed`;
    case "stripe charge.refunded": {
      // The amount is all that was refunded so far, also when this refund is the second one.
      const amount = money(body, "amount_refunded");
      return amount ? `${amount} refunded` : "Payment refunded";
    }
    case "shopify orders/create":
      return `${order(body)} created`;
    case "shopify orders/updated":
      return `${order(body)} updated`;
    case "shopify orders/cancelled":
      return `${order(body)} cancelled`;
    case "github push":
      return push(body) ?? type;
    default:
      return type;
  }
}

/** Whose event it is: the customer's email, or the repository for GitHub, whose events are not about a customer. */
export function customerOf(
  {
    sender,
    customerEmail,
  }: {
    sender: { kind: SenderKind };
    customerEmail: string | null;
  },
  bodyText: string | null,
) {
  if (customerEmail) return customerEmail;
  if (sender.kind === "github") {
    const repository =
      bodyText && at(readJson(bodyText), "repository.full_name");
    return typeof repository === "string" && repository
      ? repository
      : "not about a customer";
  }
  // We read no email from this kind, so the event may well have one.
  if (sender.kind === "other") return "customer not known";
  return "no email in this event";
}

const of = (amount: string | null) => (amount ? ` of ${amount}` : "");

function money(body: unknown, field: string) {
  const amount = at(body, `data.object.${field}`);
  const currency = at(body, "data.object.currency");
  if (typeof amount !== "number" || typeof currency !== "string") return null;
  if (!/^[a-z]{3}$/i.test(currency)) return null;
  const format = new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency,
    trailingZeroDisplay: "stripIfInteger",
  });
  // Stripe sends the smallest unit: https://docs.stripe.com/currencies#zero-decimal. Only for these is it a hundredth.
  if (format.resolvedOptions().maximumFractionDigits !== 2) return null;
  return format.format(amount / 100);
}

function order(body: unknown) {
  const name = at(body, "name");
  return typeof name === "string" && name ? `Order ${name}` : "Order";
}

function push(body: unknown) {
  const ref = at(body, "ref");
  if (typeof ref !== "string" || !ref.startsWith("refs/heads/")) return null;
  const branch = ref.slice("refs/heads/".length);
  if (at(body, "deleted") === true) return `Branch ${branch} deleted`;
  const message = at(body, "head_commit.message");
  const [firstLine] = typeof message === "string" ? message.split("\n") : [];
  return `Code ${branch === at(body, "repository.default_branch") ? "merged into" : "pushed to"} ${branch}${firstLine ? `: '${firstLine}'` : ""}`;
}
