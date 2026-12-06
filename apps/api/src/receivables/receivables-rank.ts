import type { ReceivablesSummary } from "@routeflow/pricing";
import type { ReceivableRow } from "./receivables-reader";

/**
 * W-1492: the two ranking cards of the AR dashboard, from the SAME read as the aging total (so they tie by
 * construction). Pure: no dates, no database, no money math (every figure is already rounded by the reader/pricing).
 */

export const DEFAULT_RANK_LIMIT = 5;

export interface TopOwer {
  customerId: string;
  owed: number;
  overdue: number;
  deliveredNotInvoiced: number;
}

export interface OldestOverdueInvoice {
  invoiceId: string;
  invoiceNumber: string;
  customerId: string;
  balance: number;
  dueDate: Date | null;
  daysPastDue: number;
}

const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The customers owing the most (owed money only; a delivered-not-invoiced figure rides beside), largest first. */
export function topOwers(
  byCustomer: ReceivablesSummary["byCustomer"],
  limit: number = DEFAULT_RANK_LIMIT,
): TopOwer[] {
  return Object.entries(byCustomer)
    .filter(([, t]) => t.owed > 0)
    .map(([customerId, t]) => ({
      customerId,
      owed: t.owed,
      overdue: t.overdue,
      deliveredNotInvoiced: t.deliveredNotInvoiced,
    }))
    .sort((a, b) => b.owed - a.owed || byId(a.customerId, b.customerId))
    .slice(0, limit);
}

/** The most-late owed invoices, oldest first (ties: bigger balance, then id). */
export function oldestOverdue(
  rows: readonly ReceivableRow[],
  limit: number = DEFAULT_RANK_LIMIT,
): OldestOverdueInvoice[] {
  return rows
    .filter((r) => r.kind === "OWED" && r.daysPastDue > 0 && r.balance > 0)
    .sort(
      (a, b) =>
        b.daysPastDue - a.daysPastDue || b.balance - a.balance || byId(a.invoiceId, b.invoiceId),
    )
    .slice(0, limit)
    .map((r) => ({
      invoiceId: r.invoiceId,
      invoiceNumber: r.invoiceNumber,
      customerId: r.customerId,
      balance: r.balance,
      dueDate: r.dueDate,
      daysPastDue: r.daysPastDue,
    }));
}
