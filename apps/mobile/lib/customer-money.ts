/** W-1467: wording for the operator customer screen's "Account standing" (the figures are the server's). */

/** "1 invoice" / "3 invoices"; empty when there is nothing due soon or the API did not send the figure. */
export function dueSoonCaption(dueSoon?: { count: number } | null): string {
  const n = dueSoon?.count ?? 0;
  if (n <= 0) return "";
  return `${n} ${n === 1 ? "invoice" : "invoices"}`;
}

/** The customer's own payment terms, else the business default. */
export function termsText(customer: { defaultPaymentTerms?: string | null }): string {
  return customer.defaultPaymentTerms?.trim() || "Business default";
}
