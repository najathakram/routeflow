import { OPEN_INVOICE_STATUS_VALUES } from "@routeflow/types";

/**
 * B1660 PR-3c (R-1610): the one status rule for "a credit memo can be given against this invoice". A void invoice was
 * never sold, a draft is not issued yet and a written-off one is closed; every other status, a fully paid one included,
 * stays (the per-invoice credit cap is the server's). The invoice page's "Give credit" and the form's "For invoice" list
 * both read it, so the two never disagree.
 *
 * Derived from the shared open set (L-072, R-854): an issued invoice that can still be owed takes credit, and so does a
 * paid one. No status group is listed here, so a new open status is picked up from OPEN_INVOICE_STATUS_VALUES.
 */
const OPEN: readonly string[] = OPEN_INVOICE_STATUS_VALUES;

export function invoiceTakesCredit(status: string): boolean {
  return OPEN.includes(status) || status === "PAID";
}
