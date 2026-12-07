import { roundMoney } from "@routeflow/pricing";
import {
  loadCreditHeldByCustomer,
  type AvailableCreditBatchDb,
} from "../customers/available-credit";

/**
 * W-1473 C7: the "Customer credit held" report. Money customers have paid in and not yet used, per customer: the
 * unapplied advance balance plus the open credit-note remainder. It is a LIABILITY (owed back to the customer as
 * goods or settled invoices), never revenue; the accrual net-sales ruling is unchanged.
 *
 * Every figure comes from available-credit.ts (`loadCreditHeldByCustomer`), never re-derived here, so the report
 * matches the statement and the customer list to the cent. The balances are the current ones: `asOf` is the time read.
 */

export interface CreditHeldRow {
  customerId: string;
  businessName: string;
  /** Open credit-note remainder. */
  notes: number;
  /** Unapplied advance balance (spendable advances only). */
  advances: number;
  total: number;
}

export interface CreditHeldReport {
  asOf: string;
  rows: CreditHeldRow[];
  totals: { notes: number; advances: number; total: number };
}

/** The tenant-scoped client: pass `prisma.forTenant()`, never a bare client. */
export type CreditHeldDb = AvailableCreditBatchDb & {
  customer: { findMany: (args: any) => Promise<any[]> };
};

/** Biggest holder first; ties by name so the order is stable. */
export async function readCustomerCreditHeld(
  db: CreditHeldDb,
  now: Date = new Date(),
): Promise<CreditHeldReport> {
  const held = await loadCreditHeldByCustomer(db, now);
  const ids = [...held.keys()];
  const customers =
    ids.length === 0
      ? []
      : await db.customer.findMany({
          where: { id: { in: ids } },
          select: { id: true, businessName: true },
        });
  const names = new Map(
    (customers as Array<{ id: string; businessName: string | null }>).map((c) => [
      c.id,
      c.businessName ?? "",
    ]),
  );
  const rows: CreditHeldRow[] = ids
    .map((id) => ({ customerId: id, businessName: names.get(id) ?? "", ...held.get(id)! }))
    .sort((a, b) => b.total - a.total || a.businessName.localeCompare(b.businessName));
  const sum = (k: "notes" | "advances" | "total") => roundMoney(rows.reduce((s, r) => s + r[k], 0));
  return {
    asOf: now.toISOString(),
    rows,
    totals: { notes: sum("notes"), advances: sum("advances"), total: sum("total") },
  };
}
