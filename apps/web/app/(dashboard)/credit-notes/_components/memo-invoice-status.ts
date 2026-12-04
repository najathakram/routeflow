/**
 * B1660 PR-3c (R-1610): the one status rule for "a credit memo can be given against this invoice". A void invoice was
 * never sold, a draft is not issued yet and a written-off one is closed; every other status, a fully paid one included,
 * stays (the per-invoice credit cap is the server's). The invoice page's "Give credit" and the form's "For invoice" list
 * both read it, so the two never disagree.
 */
const CLOSED_FOR_CREDIT = new Set(["VOID", "DRAFT", "WRITTEN_OFF"]);

export function invoiceTakesCredit(status: string): boolean {
  return !CLOSED_FOR_CREDIT.has(status);
}
