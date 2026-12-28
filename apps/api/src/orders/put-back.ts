import { Logger } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import type { PutBackLine } from "@routeflow/types";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { shippedQtyOf } from "../returns/returns-pieces.util";
import { orderStockReference } from "./order-stock";

/** Stock rows that book the sale itself. Any other row below 0 is what an edit took out of stock. */
const THE_SALE = /^(CREATE|PROMOTE|TEMPLATE:|UNCANCEL)/;

/**
 * W-3365: the changes that took delivered pieces off a sale and put stock back, one row per change, so the person who
 * records a return sees that some may be counted already. The only figure is what the line counts as delivered now, for no
 * record says which pieces came back: beside what was really delivered it tells pieces taken off from a typing mistake. Named only
 * when it is sure that some of its pieces are still back: the product sits on one line of the order (a stock row names no
 * line), and the change put back more than all edits ever took out for it. In doubt nothing is said, as before.
 * Staff only; a failed read answers nothing.
 */
export async function putBackLines(
  db: any,
  orderIds: string[],
  user: { role?: string | null },
): Promise<PutBackLine[]> {
  if (user.role === UserRole.CUSTOMER || user.role === UserRole.DRIVER) return [];
  try {
    const rows: Array<{ entityId: string; meta: any; createdAt: Date }> =
      await db.auditLog.findMany({
        where: {
          action: AUDIT_ACTIONS.ORDER_LINE_CORRECTED,
          entityType: "Order",
          entityId: { in: orderIds },
        },
        orderBy: { createdAt: "desc" },
        select: { entityId: true, meta: true, createdAt: true },
      });
    // stock also goes up when pieces that were never delivered are cut (the delivered figure stays) or "Never left" is answered
    const cuts = rows.filter(
      ({ meta }) =>
        Number(meta?.stockDeltaPieces) > 0 &&
        meta.deliveredQty?.before !== meta.deliveredQty?.after &&
        !meta.stampedAnswer,
    );
    if (cuts.length === 0) return [];
    const orders = [...new Set(cuts.map((r) => r.entityId))];
    const lines: any[] = await db.orderItem.findMany({ where: { orderId: { in: orders } } });
    const sales = orders.map(orderStockReference);
    const taken: any[] = await db.stockMovement.findMany({
      where: { type: "SALE", quantity: { lt: 0 }, reference: { in: sales } },
    });
    const less = (n: number, pieces: unknown) => n + Math.max(0, -Number(pieces));
    return cuts.flatMap(({ entityId, meta, createdAt }) => {
      const productId = lines.find((l) => l.id === meta.lineId)?.productId;
      const same = lines.filter((l) => l.orderId === entityId && l.productId === productId);
      if (!productId || same.length > 1) return [];
      const out = taken
        .filter((s) => s.reference === orderStockReference(entityId) && s.productId === productId)
        .reduce((n, s) => (THE_SALE.test(s.notes ?? "") ? n : less(n, s.quantity)), 0);
      // the line's own raises too: a stock row is the net of its save, so an undelivered line removed with it can hide one
      const raised = rows
        .filter((r) => r.meta?.lineId === meta.lineId)
        .reduce((n, r) => less(n, r.meta.stockDeltaPieces), 0);
      if (Number(meta.stockDeltaPieces) <= Math.max(out, raised) + 0.0005) return [];
      const { unitLabel, unitsPerBox, boxes, pieces } = same[0];
      const line = { unitLabel, unitsPerBox, boxes, pieces, qty: shippedQtyOf(same[0]) };
      return [{ orderId: entityId, productId, cutAt: createdAt.toISOString(), line }];
    });
  } catch (err) {
    new Logger("PutBack").warn(`put-back read skipped: ${(err as Error)?.message ?? err}`);
    return [];
  }
}
