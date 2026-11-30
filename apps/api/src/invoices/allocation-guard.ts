import { ConflictException } from "@nestjs/common";
import { roundMoney, toCents } from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { classifyInvoiceBalance, type ClassifiableInvoice } from "./invoice-balance-classify";

/**
 * W-1471 A2 (SA-1549, decision 2026-11-27 "Stale-read refusal"): how a standalone payment's allocation list is
 * checked against the invoices' fresh balances, read under the id-sorted lock. A REQUIRED writer option with no
 * default, so the compiler finds every caller; never derived from `source`.
 * - `SEEN_MATCHES` (the staff route): each row's `seenBalance` must equal the fresh balance in cents.
 * - `WITHIN_BALANCE` (buyer card settle, buyer cash approval: allocations computed by the server outside the lock):
 *   the amount allocated to an invoice must not exceed its fresh balance.
 */
export type AllocationCheck = "WITHIN_BALANCE" | "SEEN_MATCHES";

export interface AllocationBasisRow {
  invoiceId: string;
  invoiceNumber: string;
  amount: number;
  /** The server-issued balance the screen showed (preview `balanceBefore` or the list's `balanceDue`). */
  seenBalance?: number | null;
  /** `freshAllocationBalance(invoice)`, read under the lock. */
  balance: number;
}

export interface ChangedAllocation {
  invoiceId: string;
  invoiceNumber: string;
  seenBalance: number | null;
  balance: number;
}

/**
 * The balance both sides read: `classifyInvoiceBalance(...).balanceDue`, the invoice list's figure (`invoice-list.ts`).
 * Total minus CONFIRMED payments, floored at 0; a PAID / VOID / WRITTEN_OFF invoice reads 0, so a deliberate overpay
 * does not refuse every later save. The cutoff only feeds `isOverdue`, which is not read here.
 */
export function freshAllocationBalance(invoice: ClassifiableInvoice): number {
  return classifyInvoiceBalance(invoice, new Date()).balanceDue;
}

/**
 * Whole cents of a seen figure, or null when it is not an exact, finite, non-negative cents value: a figure that
 * `roundMoney` would move (99.999) is a different figure, never accepted as 100.00.
 */
function exactCents(v: number): number | null {
  if (!Number.isFinite(v) || v < 0 || roundMoney(v) !== v) return null;
  return toCents(v);
}

/**
 * Refuses the whole payment with 409 `ALLOCATION_BALANCE_CHANGED { changed }` when any row's basis moved, listing
 * every changed invoice with its fresh balance. Runs after the per-row checks and before the first write, so a
 * refusal writes nothing and rolls the key claim back. Returns the invoice ids of `SEEN_MATCHES` rows that carried
 * no `seenBalance` (an old client): they are written as before and the caller logs them, until A7 requires it.
 */
export function assertAllocationBasis(
  check: AllocationCheck,
  rows: readonly AllocationBasisRow[],
): { unchecked: string[] } {
  const changed: ChangedAllocation[] = [];
  const unchecked: string[] = [];
  if (check === "SEEN_MATCHES") {
    for (const r of rows) {
      if (r.seenBalance == null) {
        unchecked.push(r.invoiceId);
        continue;
      }
      // [L-O2]: seen equal to fresh with an amount above it is a deliberate overpay, not a change.
      if (exactCents(r.seenBalance) !== toCents(r.balance))
        changed.push({
          invoiceId: r.invoiceId,
          invoiceNumber: r.invoiceNumber,
          seenBalance: r.seenBalance,
          balance: roundMoney(r.balance),
        });
    }
  } else {
    // Two rows on one invoice share its balance, as the old sequential check (row 2 saw row 1's write) did.
    const byInvoice = new Map<string, { row: AllocationBasisRow; cents: number }>();
    for (const r of rows) {
      const seen = byInvoice.get(r.invoiceId);
      byInvoice.set(r.invoiceId, { row: r, cents: (seen?.cents ?? 0) + toCents(r.amount) });
    }
    for (const { row, cents } of byInvoice.values())
      if (cents > toCents(row.balance))
        changed.push({
          invoiceId: row.invoiceId,
          invoiceNumber: row.invoiceNumber,
          seenBalance: null,
          balance: roundMoney(row.balance),
        });
  }
  if (changed.length > 0)
    throw new ConflictException({
      code: API_ERROR_CODES.ALLOCATION_BALANCE_CHANGED,
      message: `Payments on invoice ${changed.map((c) => c.invoiceNumber).join(", ")} changed while this payment was being prepared. Nothing was recorded; check the new balance and try again.`,
      changed,
    });
  return { unchecked };
}
