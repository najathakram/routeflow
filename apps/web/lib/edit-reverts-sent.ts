import type { OrderItemsSave } from "@/lib/api/orders";

/**
 * B1372 (SA-1177 K2, owner box Q2 "Warn, re-send at hand-over"): the confirm before an items edit turns an invoice that was
 * already sent back into a draft. The numbers are the order read's `editRevertsSentInvoices` (the edit's own revert set,
 * computed by the server); nothing here re-derives which invoices revert. Pure, so the page and its test cannot drift.
 */
export const EDIT_REVERTS_SENT_TITLE = "Invoice already issued";
export const EDIT_REVERTS_SENT_CONFIRM = "Edit anyway";

export function editRevertsSentCopy(numbers: readonly string[] | null | undefined): string | null {
  const list = (numbers ?? []).filter(Boolean);
  if (list.length === 0) return null;
  if (list.length === 1) {
    return (
      `Invoice ${list[0]} was already issued. This edit turns it back into a draft. ` +
      "It is issued again when the order is handed over or delivered."
    );
  }
  const names = `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
  return (
    `Invoices ${names} were already issued. This edit turns them back into drafts. ` +
    "They are issued again when the order is handed over or delivered."
  );
}

/** W-3887: the save as `buildItemUpdates` makes it when only line notes changed, or a price was typed again (W-3965): the server leaves a sent invoice sent. */
export const carriesOnlyNotes = (
  edit: Pick<OrderItemsSave, "items" | "shippingFee" | "appliedCreditNotes" | "inlineReturn">,
): boolean =>
  (edit.shippingFee ?? edit.appliedCreditNotes ?? edit.inlineReturn) == null &&
  edit.items.length > 0 &&
  edit.items.every(
    (i) =>
      ("notes" in i || "priceTyped" in i) &&
      Object.keys(i).every((k) => ["id", "action", "notes", "priceTyped"].includes(k)),
  );
