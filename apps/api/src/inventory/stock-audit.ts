import type { Prisma } from "@prisma/client";
import { writeAuditEvent, type AuditEvent, type AuditTx } from "../audit/audit-event";
import { auditActorOf } from "../audit/request-actor";
import { stockLedgerFields } from "../audit/stock-ledger-fields";
import { currentRequestRole } from "../tenant/impersonation-context";

/**
 * W-1504 PR2 (SA-1504 cosign): the `stock.adjusted` row of every ADJUSTMENT movement a person causes (stock adjust,
 * count accept, stock-sync import, variant assign). One row per applied movement, written with the caller's own
 * transaction client after `applyStockMovements` (which holds the product lock and stamps `stockAfter`), so the row
 * commits or rolls back with the movement. Stock only, never a cost or a value (the COST area owns those). A replay
 * writes no movement and so no row; a zero delta writes none. Before, after and reason come from `stockLedgerFields`,
 * the same rule the History ledger line uses; the actor from `auditActorOf` (R-597), who also reads the request's
 * support operator, so no caller passes one.
 */
type Qty = Prisma.Decimal | number;

/** What was planned for a movement: its signed pieces and why. Rows a zero delta dropped are skipped here too. */
export type PlannedStockMove = {
  quantity?: Qty;
  reason?: string | null;
  reasonNote?: string | null;
};
export type AppliedStockMove = {
  id: string;
  productId: string;
  stockAfter: Prisma.Decimal | null;
};

export function stockAdjustedEvent(input: {
  tenantId: string;
  planned: PlannedStockMove;
  applied: AppliedStockMove;
  performedById: string | null;
  via?: "STAFF" | "IMPORT";
}): AuditEvent {
  const f = stockLedgerFields({
    quantity: input.planned.quantity ?? null,
    stockAfter: input.applied.stockAfter,
    reason: input.planned.reason ?? null,
    reasonNote: input.planned.reasonNote ?? null,
  });
  return {
    tenantId: input.tenantId,
    action: "stock.adjusted",
    entity: { type: "Product", id: input.applied.productId },
    actor: auditActorOf({ sub: input.performedById, role: currentRequestRole() }, input.via),
    before: f.before,
    after: f.after,
    reason: f.reason,
    refs: [{ type: "StockMovement", id: input.applied.id }],
  };
}

/**
 * W-3428: a typed count, or a stock file (W-3410), that fits what RouteFlow has. This row is its only record: a stock row of 0 pieces would change
 * cost replays, the dead stock list and what a later undo may do.
 */
export async function writeStockCounted(
  tx: AuditTx,
  input: {
    tenantId: string;
    productId: string;
    stock: Qty;
    reason?: string | null;
    reasonNote?: string | null;
    performedById: string;
    via?: "STAFF" | "IMPORT";
  },
): Promise<void> {
  const { reason = null, reasonNote = null, stock: stockAfter } = input;
  await writeAuditEvent(tx, {
    tenantId: input.tenantId,
    action: "stock.counted",
    entity: { type: "Product", id: input.productId },
    actor: auditActorOf({ sub: input.performedById, role: currentRequestRole() }, input.via),
    ...stockLedgerFields({ quantity: 0, stockAfter, reason, reasonNote }),
    refs: [],
  });
}

/**
 * Writes one row per applied movement. `planned` is the movements' rows in input order; a zero quantity was dropped by
 * `applyStockMovements`, so it is dropped here too, and what is left must pair one to one with `applied`.
 */
export async function writeStockAdjusted(
  tx: AuditTx,
  input: {
    tenantId: string;
    planned: readonly PlannedStockMove[];
    applied: readonly AppliedStockMove[];
    performedById: string | null;
    via?: "STAFF" | "IMPORT";
  },
): Promise<number> {
  const moved = input.planned.filter(
    (p) => p.quantity == null || Number(p.quantity.toString()) !== 0,
  );
  if (moved.length !== input.applied.length)
    throw new Error(
      `stock audit: ${moved.length} planned movements but ${input.applied.length} applied`,
    );
  for (const [i, applied] of input.applied.entries()) {
    if (applied.stockAfter == null) continue;
    // eslint-disable-next-line no-await-in-loop -- one tx client, sequential by design
    await writeAuditEvent(
      tx,
      stockAdjustedEvent({
        tenantId: input.tenantId,
        planned: moved[i],
        applied,
        performedById: input.performedById,
        via: input.via,
      }),
    );
  }
  return input.applied.length;
}
