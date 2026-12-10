import { roundMoney } from "@routeflow/pricing";
import { formatMoney } from "../../messaging/messaging.helpers";
import { csvCell } from "../stage/issues-csv";
import {
  isPostingCustomer,
  willPostItems,
  type OpeningPlan,
  type OpeningPlanCustomer,
  type OpeningPlanItem,
} from "./opening-post-plan";

const money = (cents: number) => formatMoney(cents / 100);
const label = (c: OpeningPlanCustomer) => c.sourceCustomerKeys.join(" / ");
const net = (items: OpeningPlanItem[]) =>
  items.reduce((a, i) => a + (i.kind === "CREDIT" ? -i.amountCents : i.amountCents), 0);

type HeldCustomer = OpeningPlanCustomer & { hold: NonNullable<OpeningPlanCustomer["hold"]> };

/**
 * Why a customer is held, in the User seat's words (IF-3b ruling 7). One case per hold code and no default, so a
 * new code fails the build.
 */
function heldReason(c: HeldCustomer): string {
  const amount = money(c.hold.amountCents ?? 0);
  switch (c.hold.code) {
    case "NO_CUSTOMER":
      return "No matching customer in RouteFlow. Match or create the customer, then upload again.";
    case "CUSTOMER_REMOVED":
      return "Customer was deleted after upload.";
    case "TOTALS_DIFFER":
      return `Your total is ${money(c.sourceNetCents)}, but the invoices add up to ${money(c.stagedNetCents)} (${amount} apart). Check the report, then upload it again.`;
    case "MONEY_SINCE_CUTOVER":
      return `${amount} received since the cutover day is not yet applied. Confirm it is not already in your file.`;
    case "AMOUNT_TOO_LARGE":
      return `An item of ${amount} is larger than one invoice or credit can hold. Split it in your file, then upload again.`;
    case "NEGATIVE_AMOUNT":
      return `An item has a negative balance of ${amount}. Fix the sign in your file, then upload again.`;
    case "HAS_ERROR_ITEM":
      return "An item for this customer has an error in the file. Fix the file, then upload again.";
  }
}

/** IF-3b PR6: the dry-run text an owner reads before a live post. Nothing in it writes or reserves anything. */
export function renderDryRunText(plan: OpeningPlan, _businessName: string): string {
  const posting = plan.customers.filter(isPostingCustomer);
  const held = plan.customers.filter((c): c is HeldCustomer => c.hold !== null);
  const heldItems = held.flatMap(willPostItems);
  // What the file says these customers owe: an error-only customer has no staged item, but its amount is held.
  const heldCents = held.reduce((sum, c) => sum + c.sourceNetCents, 0);
  const invoiceCents = net(posting.flatMap(willPostItems).filter((i) => i.kind === "INVOICE"));
  return [
    "Preview. Nothing has been posted yet.",
    `Will post: ${plan.totals.invoices} invoices (${money(invoiceCents)}) for ${posting.length} customers.`,
    `Already past due on posting: ${plan.totals.pastDue} invoices. They will show as Overdue straight away.`,
    `Held: ${held.length} customers (${heldItems.length} items, ${money(heldCents)}). Held customers are not posted.`,
    ...held.map((c) => `${label(c)}: ${heldReason(c)}`),
    "Reminders: Off. Credit limit: opening balances are not counted.",
    "To post, type the business name to confirm.",
  ].join("\n");
}

/** Every item of the plan, one CSV row each, with its state and its customer's hold; cells are formula-safe. */
export function renderDryRunCsv(plan: OpeningPlan): string {
  const head = ["Customer", "Marker", "Kind", "Number", "Date", "Due", "Amount", "State", "Held"];
  const rows = plan.customers.flatMap((c) =>
    c.items.map((i) =>
      [
        label(c),
        i.marker,
        i.kind,
        i.sourceNumber,
        i.docDate,
        i.dueDate,
        roundMoney(i.amountCents / 100).toFixed(2),
        i.state,
        c.hold?.code ?? null,
      ]
        .map((v) => csvCell(v))
        .join(","),
    ),
  );
  return [head.join(","), ...rows].join("\r\n") + "\r\n";
}
