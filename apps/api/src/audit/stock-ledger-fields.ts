import { isMarkedNote } from "../inventory/stock-mark";

/**
 * W-1504 PR2: the one rule for how a stock movement reads as a trail entry. The History ledger line
 * (`audit-history-query.ts` `movementLine`) and the `stock.adjusted` audit row (`inventory/stock-audit.ts`) both take
 * their before, after and reason from here, so the two views of one movement cannot drift apart.
 */
type Num = { toString(): string } | number | null;

/** Stock quantities are Decimal(10,3): integer math at that scale, never a float residue. */
export const qty3 = (v: Num): number | null =>
  v == null ? null : Math.round(Number(v.toString()) * 1000) / 1000;

export function stockLedgerFields(m: {
  quantity: Num;
  stockAfter: Num;
  reason: string | null;
  reasonNote: string | null;
  notes?: string | null;
}): {
  before: { stock: number } | null;
  after: { stock: number } | null;
  reason: string | null;
} {
  const afterQty = qty3(m.stockAfter);
  const q = qty3(m.quantity);
  const beforeQty = afterQty != null && q != null ? Math.round((afterQty - q) * 1000) / 1000 : null;
  return {
    before: beforeQty == null ? null : { stock: beforeQty },
    after: afterQty == null ? null : { stock: afterQty },
    // The reason and its note joined as the ledger line shows them; a marked row has none, its note says why (W-3429).
    reason:
      [m.reason, m.reasonNote?.trim()].filter((s) => !!s).join(": ") ||
      (isMarkedNote(m.notes) ? m.notes : null),
  };
}
