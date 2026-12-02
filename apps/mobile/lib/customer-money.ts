/**
 * W-1467: wording for the operator customer screen's "Account standing" and Recent transactions (the figures are the
 * server's; these helpers only pick and word them).
 */

/** "1 invoice" / "3 invoices"; empty when there is nothing due soon or the API did not send the figure. */
export function dueSoonCaption(dueSoon?: { count: number } | null): string {
  const n = dueSoon?.count ?? 0;
  if (n <= 0) return "";
  return `${n} ${n === 1 ? "invoice" : "invoices"}`;
}

/**
 * The Due soon figure. R-454: a missing figure (statement not loaded or failed, or an API that does not send `dueSoon`)
 * is a dash, never "$0.00", which would read as "nothing due soon".
 */
export function dueSoonAmount(
  dueSoon: { balance: number } | null | undefined,
  fmt: (n: number) => string,
): string {
  return dueSoon ? fmt(dueSoon.balance) : "—";
}

const text = (v: string | null | undefined): string | null => (v ? v.trim() || null : null);

/**
 * The Terms row, mirroring web (`apps/web/lib/counter-customer-credit.ts`, R-454): the customer's own terms; else the
 * business default from `/settings/invoice`, marked as the default; else "Not set". `businessDefault` is `undefined`
 * while the settings read is pending or failed (a dash: unknown, not "Not set"), and `null` or "" when the business
 * has no default terms.
 */
export function termsText(
  customer: { defaultPaymentTerms?: string | null },
  businessDefault: string | null | undefined,
): string {
  const own = text(customer.defaultPaymentTerms);
  if (own) return own;
  if (businessDefault === undefined) return "—";
  const fallback = text(businessDefault);
  return fallback ? `${fallback} (business default)` : "Not set";
}

/**
 * W-1467: a statement figure (Total invoiced, Payments received), the server's number as it is. R-454: a missing figure
 * (statement loading or failed) is a dash, never "$0.00".
 */
export function statementFigure(
  value: number | null | undefined,
  fmt: (n: number) => string,
): string {
  return value == null ? "—" : fmt(value);
}

/** How many ledger rows the customer screen's Recent transactions shows (web CustomerMoneyOverview: 5). */
export const RECENT_TRANSACTIONS = 5;

/**
 * W-1467: the newest rows of the server's statement ledger, in the server's order (it sorts newest first); `null` while
 * the statement is loading or failed (a dash, not "No transactions yet").
 */
export function recentTransactions<T>(
  statement: { transactions: T[] } | null | undefined,
): T[] | null {
  return statement ? statement.transactions.slice(0, RECENT_TRANSACTIONS) : null;
}

/** Where a Recent transactions row opens: an invoice opens the invoice; credit notes and advances have no row target. */
export function transactionHref(tx: { id: string; type: string }): string | null {
  return tx.type === "INVOICE" ? `/(operator)/invoices/${tx.id}` : null;
}

/** View all: the customer's full statement (the mobile twin of web's Billing tab ledger). */
export function statementHref(customerId: string): string {
  return `/(operator)/customers/${customerId}/statement`;
}
