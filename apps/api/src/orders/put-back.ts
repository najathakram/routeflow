import { Logger } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import type { PutBackLine } from "@routeflow/types";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";

/**
 * W-3365: the changes that took delivered pieces off a sale and put stock back, one row per change as the correction recorded
 * it, so the person who records a return sees that some may be counted already. Never a figure and never a sum: no record says
 * which pieces came back. Staff only; a failed read answers nothing.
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
    const lines: Array<{ id: string; productId: string }> = await db.orderItem.findMany({
      where: { id: { in: cuts.map((r) => r.meta.lineId) } },
      select: { id: true, productId: true },
    });
    const productOf = new Map(lines.map((l) => [l.id, l.productId]));
    return cuts.flatMap(({ entityId, meta, createdAt }) => {
      const productId = productOf.get(meta.lineId);
      return productId ? [{ orderId: entityId, productId, cutAt: createdAt.toISOString() }] : [];
    });
  } catch (err) {
    new Logger("PutBack").warn(`put-back read skipped: ${(err as Error)?.message ?? err}`);
    return [];
  }
}
