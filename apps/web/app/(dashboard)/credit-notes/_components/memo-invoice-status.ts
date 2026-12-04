import type { InvoiceStatus } from "@routeflow/types";

/**
 * B1660 PR-3c (R-1610): the one status rule for "a credit memo can be given against this invoice". A void invoice was
 * never sold, a draft is not issued yet and a written-off one is closed; every other status, a fully paid one included,
 * stays (the per-invoice credit cap is the server's). The invoice page's "Give credit" and the form's "For invoice" list
 * both read it, so the two never disagree.
 *
 * Typed `Record<InvoiceStatus, boolean>` (L-072): a new invoice status will not compile until it is decided here.
 */
const TAKES_CREDIT: Record<InvoiceStatus, boolean> = {
  DRAFT: false,
  SENT: true,
  VIEWED: true,
  PARTIAL: true,
  PAID: true,
  OVERDUE: true,
  VOID: false,
  WRITTEN_OFF: false,
};

export function invoiceTakesCredit(status: string): boolean {
  // A status this file has not heard of (a stale client against a newer server) is offered, as before; the server caps it.
  return TAKES_CREDIT[status as InvoiceStatus] ?? true;
}
