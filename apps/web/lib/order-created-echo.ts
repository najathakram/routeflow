/**
 * Row 604 F17: the tab that created an order also receives the realtime `order.created` event for it. Recording the
 * order here lets the realtime handler skip its "New order placed" toast, so one order gives one toast.
 */
const mine = new Map<string, number>();
const REMEMBER_MS = 60_000;
/** How long the realtime toast waits, so a create response that lands after the event can still claim it. */
export const ECHO_GRACE_MS = 1500;

export function markOrderCreatedHere(orderNumber: string | null | undefined): void {
  if (orderNumber) mine.set(orderNumber, Date.now());
}

export function wasCreatedHere(orderNumber: string | null | undefined): boolean {
  if (!orderNumber) return false;
  const at = mine.get(orderNumber);
  if (at === undefined) return false;
  if (Date.now() - at > REMEMBER_MS) {
    mine.delete(orderNumber);
    return false;
  }
  return true;
}

/**
 * W-1870 PR-5 (V2): a sale rung on the new-invoice page answers with its invoice, not always its order number. The page
 * remembers the invoice id; the saved invoice page, which reads the order's number, claims the echo for it, so one sale
 * gives one toast ("Sale recorded"), not that plus "New order placed".
 */
const invoicesMine = new Map<string, number>();

export function markInvoiceCreatedHere(invoiceId: string | null | undefined): void {
  if (invoiceId) invoicesMine.set(invoiceId, Date.now());
}

/** Called by the saved invoice page once it has the order's number; a no-op for an invoice this tab did not just create. */
export function claimOrderEchoForInvoice(
  invoiceId: string | null | undefined,
  orderNumber: string | null | undefined,
): void {
  if (!invoiceId || !orderNumber) return;
  const at = invoicesMine.get(invoiceId);
  if (at === undefined) return;
  if (Date.now() - at > REMEMBER_MS) {
    invoicesMine.delete(invoiceId);
    return;
  }
  markOrderCreatedHere(orderNumber);
}
