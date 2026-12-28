import { Logger } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { toPieces } from "@routeflow/pricing";
import type { PutBackLine } from "@routeflow/types";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";

/**
 * W-3365: the changes that took delivered pieces off a sale and put stock back, one row per change as the correction recorded
 * it, so the person who records a return sees that some may be counted already. Never a figure and never a sum: no record says
 * which pieces came back. Left out once the same line was raised back: those pieces are out again, so a return of them is new.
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
    const lines: any[] = await db.orderItem.findMany({
      where: { id: { in: cuts.map((r) => r.meta.lineId) } },
      include: { product: { select: { unitsPerBox: true } } },
    });
    return cuts.flatMap(({ entityId, meta, createdAt }) => {
      const line = lines.find((l) => l.id === meta.lineId);
      if (!line) return [];
      // in pieces: an old line without a split counts in its product's box
      const size = (boxes: unknown, ...figures: unknown[]) =>
        Math.max(...figures.map((q) => toPieces({ boxes }, q ?? 0, line.product?.unitsPerBox)));
      // a raise on a delivered order leaves no correction row, so the line as it is now counts too
      const later = rows
        .filter((r) => r.meta?.lineId === line.id && r.meta.boxes && r.createdAt > createdAt)
        .flatMap(({ meta: m }) =>
          ["before", "after"].map((s) => size(m.boxes[s], m.qty?.[s], m.deliveredQty?.[s])),
        );
      if (line.status !== "CANCELLED") later.push(size(line.boxes, line.qty, line.deliveredQty));
      if (Math.max(...later) >= size(meta.boxes?.before, meta.deliveredQty.before)) return [];
      return [{ orderId: entityId, productId: line.productId, cutAt: createdAt.toISOString() }];
    });
  } catch (err) {
    new Logger("PutBack").warn(`put-back read skipped: ${(err as Error)?.message ?? err}`);
    return [];
  }
}
