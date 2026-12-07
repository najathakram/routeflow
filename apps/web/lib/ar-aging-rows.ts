import type { ArAgingColumnWire, ArAgingCustomerRowWire } from "@routeflow/types";

export interface ArAgingCustomerRow {
  name: string;
  /** The server's owed balance per bucket key (the one receivables reader); nothing is summed here. */
  buckets: Record<string, number>;
  /** The server's owed total for the customer (reader `byCustomer.owed`). */
  owed: number;
  /** #1529: any of this customer's invoices has an overdue deposit (a flag; never moves an amount). */
  depositOverdue: boolean;
}

/**
 * W-1503 R2w: the AR Aging Summary's per-customer rows, keyed by customer id. The API sends each customer's per-bucket
 * and owed amounts from the one receivables reader (`customerRows`); this only re-keys them. An older API response
 * without the list yields no rows.
 */
export function agingCustomerRows(
  list?: readonly ArAgingCustomerRowWire[] | null,
): Record<string, ArAgingCustomerRow> {
  const out: Record<string, ArAgingCustomerRow> = {};
  for (const r of list ?? []) {
    out[r.customerId] = {
      name: r.businessName,
      buckets: r.buckets,
      owed: r.owed,
      depositOverdue: r.depositOverdue === true,
    };
  }
  return out;
}

/** W-1503 R2w: a column's header from the server's day bounds ("Current", "1–30 days", "91+ days"). */
export function agingColumnLabel(c: ArAgingColumnWire): string {
  if (c.fromDay === 0 && c.toDay === 0) return "Current";
  return c.toDay === null ? `${c.fromDay}+ days` : `${c.fromDay}–${c.toDay} days`;
}

/**
 * The ruling's caption under the interval buttons (SA-1551 R2w section 2).
 */
export function agingCaption(intervalDays: number): string {
  return `Grouped by ${intervalDays} days. Totals match the dashboard.`;
}

/** The delivered, not yet invoiced line (SA-1164), or null when there is none. Its own line, never in the total. */
export function deliveredLine(
  amount: number | undefined | null,
  count: number | undefined,
  fmt: (n: number) => string,
): string | null {
  if (!amount || amount <= 0) return null;
  const n = count ?? 0;
  return `Delivered, not yet invoiced: ${fmt(amount)}${n > 0 ? ` on ${n} ${n === 1 ? "invoice" : "invoices"}` : ""} (not in the total)`;
}

/**
 * SA-1026 A-G11: the aging report's To collect column. The server sums each customer's To collect balance with the one rule
 * (`toCollectByCustomer`); this only keys it by customer id. An older server (no list) marks nobody.
 */
export function toCollectLookup(
  list?: readonly { customerId: string; count: number; balance: number }[] | null,
): Record<string, { count: number; balance: number }> {
  const out: Record<string, { count: number; balance: number }> = {};
  for (const r of list ?? []) out[r.customerId] = { count: r.count, balance: r.balance };
  return out;
}

/** #1529: the one summary line for the API's top-level `depositOverdue`, or null when there is none. */
export function depositOverdueLine(
  summary: { count: number; outstanding: number } | undefined | null,
  fmt: (n: number) => string,
): string | null {
  if (!summary || summary.count <= 0) return null;
  const noun = summary.count === 1 ? "deposit" : "deposits";
  return `${summary.count} ${noun} overdue · ${fmt(summary.outstanding)} outstanding`;
}
