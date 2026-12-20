import type { CreditUseLine } from "@routeflow/types";
import { fmt } from "@/lib/formatting";

/**
 * One line per use of a credit: "Used $40.00 on INV-0042 · Dec 3, 2026"; an undone use ends " · undone". The day is the
 * business's own (`zone`); with no zone yet it is left off rather than shown on the browser's clock. The parts are split
 * so the screen can link the invoice number alone.
 */
export function creditUseLineParts(l: CreditUseLine, zone: string | undefined) {
  const day = zone
    ? new Date(l.at).toLocaleDateString("en-US", {
        timeZone: zone,
        month: "short",
        day: "numeric",
        year: "numeric",
      })
    : null;
  const tail = [day, l.status === "UNDONE" ? "undone" : null].filter(Boolean);
  return {
    head: `Used ${fmt(l.amount)} on `,
    invoice: l.invoiceNumber ?? "an invoice",
    tail: tail.map((t) => ` \u00b7 ${t}`).join(""),
  };
}

export function creditUseLineText(l: CreditUseLine, zone: string | undefined): string {
  const { head, invoice, tail } = creditUseLineParts(l, zone);
  return head + invoice + tail;
}

export const earlierUsesText = (more: number): string =>
  `And ${more} earlier ${more === 1 ? "use" : "uses"}`;

/** Display gate only: the invoice read is FINANCE or ORDERS (invoices.controller), so an operator with both off gets plain text. */
export function mayOpenInvoice(
  role: string | null | undefined,
  deniedGroups: readonly string[],
): boolean {
  if (role === "TENANT_ADMIN") return true;
  return (
    role === "OPERATOR" && !(deniedGroups.includes("FINANCE") && deniedGroups.includes("ORDERS"))
  );
}
