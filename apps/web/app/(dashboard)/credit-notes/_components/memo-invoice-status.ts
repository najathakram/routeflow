import { isOpenInvoiceStatus } from "@/lib/open-invoice-status";

/**
 * B1660 PR-3c (R-1610): the one status rule for "a credit memo can be given against this invoice". A void invoice was
 * never sold, a draft is not issued yet and a written-off one is closed; every other status, a fully paid one included,
 * stays (the per-invoice credit cap is the server's). The invoice page's "Give credit" and the form's "For invoice" list
 * both read it, so the two never disagree.
 *
 * Derived from the shared open set (L-072, R-854): an issued invoice that can still be owed takes credit, and so does a
 * paid one. No status group is listed here, so a new open status is picked up from the shared open set (isOpenInvoiceStatus).
 */
export function invoiceTakesCredit(status: string): boolean {
  return isOpenInvoiceStatus(status) || status === "PAID";
}

/**
 * B1660 R-1619: the one rule for "Use on INV-n" after an amount save. The form can offer a paid invoice (it takes a
 * credit memo), but the memo page's apply dialog and the server (CREDIT_NOT_APPLICABLE) take only an open one. A next
 * step must read the same rule as the refusal behind it (the #5027 class). No status known promises nothing.
 */
export function useOnOffered(status?: string): boolean {
  return status !== undefined && isOpenInvoiceStatus(status);
}
