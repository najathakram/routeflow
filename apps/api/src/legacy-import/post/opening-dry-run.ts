import { formatMoney } from "../../messaging/messaging.helpers";
import { csvCell } from "../stage/issues-csv";
import type { OpeningPlan, OpeningPlanCustomer, OpeningPlanItem } from "./opening-post-plan";

const money = (cents: number) => formatMoney(cents / 100);
const label = (c: OpeningPlanCustomer) => c.sourceCustomerKeys.join(" / ");
const willPost = (c: OpeningPlanCustomer) => c.items.filter((i) => i.state === "WILL_POST");
const net = (items: OpeningPlanItem[]) =>
  items.reduce((a, i) => a + (i.kind === "CREDIT" ? -i.amountCents : i.amountCents), 0);

/** Why a customer is held, in the User seat's words (IF-3b ruling 7). */
function heldReason(c: OpeningPlanCustomer): string {
  const amount = money(c.hold?.amountCents ?? 0);
  switch (c.hold?.code) {
    case "NO_CUSTOMER":
      return "No matching customer in RouteFlow. Match or create the customer, then upload again.";
    case "CUSTOMER_REMOVED":
      return "Customer was deleted after upload.";
    case "TOTALS_DIFFER":
      return `Totals differ by ${amount}. Your file says ${money(c.sourceNetCents)}; open items add up to ${money(c.stagedNetCents)}.`;
    case "MONEY_SINCE_CUTOVER":
      return `${amount} received since the cutover day is not yet applied. Confirm it is not already in your file.`;
    case "AMOUNT_TOO_LARGE":
      return `An item of ${amount} is larger than an invoice can hold.`;
    default:
      return "An item for this customer has an error in the file. Fix the file, then upload again.";
  }
}

/** IF-3b PR6: the dry-run text an owner reads before a live post. Nothing in it writes or reserves anything. */
export function renderDryRunText(plan: OpeningPlan, businessName: string): string {
  const posting = plan.customers.filter((c) => !c.hold && willPost(c).length > 0);
  const held = plan.customers.filter((c) => c.hold);
  const heldItems = held.flatMap(willPost);
  const invoiceCents = net(posting.flatMap(willPost).filter((i) => i.kind === "INVOICE"));
  return [
    `Dry run for ${businessName}. Nothing has been posted.`,
    `Will post: ${plan.totals.invoices} invoices (${money(invoiceCents)}) for ${posting.length} customers.`,
    `Already past due on posting: ${plan.totals.pastDue} invoices. They will show as Overdue straight away.`,
    `Held: ${held.length} customers (${heldItems.length} items, ${money(net(heldItems))}). Held customers are not posted.`,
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
        (i.amountCents / 100).toFixed(2),
        i.state,
        c.hold?.code ?? null,
      ]
        .map((v) => csvCell(v))
        .join(","),
    ),
  );
  return [head.join(","), ...rows].join("\r\n") + "\r\n";
}
