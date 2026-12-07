import type { Prisma } from "@prisma/client";
import { writeAuditEvent, type AuditEvent, type AuditTx } from "../audit/audit-event";

/**
 * W-1504 PR2 (SA-1504 cosign): the `stock.adjusted` row of a stock adjustment or a count accept. One row per applied
 * ADJUSTMENT movement, written with the caller's own transaction client after `applyStockMovements` (which holds the
 * product lock and stamps `stockAfter`), so the row commits or rolls back with the movement. The snapshot is stock only
 * (3 dp, the column's scale): never a cost or a value, the COST area owns those. A replay writes no movement and so no
 * row; a zero delta writes none.
 */
type Qty = Prisma.Decimal;

export type StockAdjustedInput = {
  tenantId: string;
  productId: string;
  movementId: string;
  /** The signed pieces the movement moved. */
  delta: Qty;
  /** The counter the movement's update returned (null on a row the helper did not stamp). */
  stockAfter: Qty | null;
  reason: string | null;
  reasonNote: string | null;
  actor: { userId: string | null; impersonatedBy: string | null };
};

const at3 = (v: Qty): number => Math.round(Number(v.toString()) * 1000) / 1000;

/** The reason and its note joined as the ledger line shows them. */
const reasonText = (reason: string | null, note: string | null): string | null =>
  [reason, note?.trim()].filter((s) => !!s).join(": ") || null;

export function stockAdjustedEvent(input: StockAdjustedInput & { stockAfter: Qty }): AuditEvent {
  const after = at3(input.stockAfter);
  return {
    tenantId: input.tenantId,
    action: "stock.adjusted",
    entity: { type: "Product", id: input.productId },
    actor: { ...input.actor, via: "STAFF" },
    before: { stock: Math.round((after - at3(input.delta)) * 1000) / 1000 },
    after: { stock: after },
    reason: reasonText(input.reason, input.reasonNote),
    refs: [{ type: "StockMovement", id: input.movementId }],
  };
}

/** Writes the row; returns whether one was written (no `stockAfter` or a zero delta writes none). */
export async function writeStockAdjusted(tx: AuditTx, input: StockAdjustedInput): Promise<boolean> {
  if (input.stockAfter == null || input.delta.eq(0)) return false;
  await writeAuditEvent(tx, stockAdjustedEvent({ ...input, stockAfter: input.stockAfter }));
  return true;
}
