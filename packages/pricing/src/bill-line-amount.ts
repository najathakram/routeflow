/** A bill line as create/update receive it or as a stored row reads: qty and either cost field. */
export interface BillLineAmounts {
  qty?: unknown;
  unitCost?: unknown;
  unitPrice?: unknown;
}

/**
 * The ONE unrounded money of a vendor-bill line, in the line's own unit: `(qty || 1) x (unitCost ??
 * unitPrice ?? 0)`. A missing or zero qty is 1 and a missing unitCost falls back to unitPrice; the API's
 * `billLinesTotal` and the PO reconciliation both price lines through this, so they cannot disagree.
 * Signed: a discount or deposit-return line is negative.
 */
export function billLineAmount(item: BillLineAmounts): number {
  return (Number(item.qty) || 1) * Number(item.unitCost ?? item.unitPrice ?? 0);
}
