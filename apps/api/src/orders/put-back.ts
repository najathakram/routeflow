import { Logger } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import type { PutBackLine } from "@routeflow/types";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { boxIntrosOf, introsAfter, packFactor } from "../products/pack-intro-undo";
import { orderStockReference } from "./order-stock";

/**
 * W-3365: the pieces of each product that a correction took off a delivered order, that went back on the shelf and are still
 * there, so the person who counts a return doesn't count the same goods again. Read from the order's own stock log: a raise,
 * a new line or another unit nets out by itself. Words only, no limit reads it. Staff only; a failed read answers nothing.
 */
export async function putBackLines(
  db: any,
  orderIds: string[],
  user: { role?: string },
  productIds?: string[],
): Promise<PutBackLine[]> {
  if (user.role === UserRole.CUSTOMER || user.role === UserRole.DRIVER || !orderIds.length)
    return [];
  try {
    const rows: Array<{ entityId: string; meta: any; createdAt: Date }> =
      await db.auditLog.findMany({
        where: {
          action: AUDIT_ACTIONS.ORDER_LINE_CORRECTED,
          entityType: "Order",
          entityId: { in: orderIds },
        },
        orderBy: { createdAt: "asc" },
        select: { entityId: true, meta: true, createdAt: true },
      });
    // each order's first correction that put goods back; a cut before it was made before the goods left ("Never left" isn't one)
    const first = new Map<string, { orderId: string; at: Date }>();
    for (const { entityId, meta, createdAt } of rows) {
      const ref = orderStockReference(entityId);
      if (Number(meta?.stockDeltaPieces) > 0 && !meta.stampedAnswer && !first.has(ref))
        first.set(ref, { orderId: entityId, at: createdAt });
    }
    if (first.size === 0) return [];
    const log: any[] = await db.stockMovement.findMany({
      where: {
        type: "SALE",
        reference: { in: [...first.keys()] },
        ...(productIds ? { productId: { in: productIds } } : {}),
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { reference: true, productId: true, quantity: true, createdAt: true },
    });
    // a save writes its stock row after its correction row
    const moves = log.filter((m) => m.createdAt >= first.get(m.reference)!.at);
    const products: string[] = [...new Set(moves.map((m) => m.productId))];
    const boxes = new Map(
      await Promise.all(products.map(async (id) => [id, await boxIntrosOf(db, id)] as const)),
    );
    const back = new Map<string, PutBackLine>();
    for (const { reference, productId, quantity, createdAt } of moves) {
      const { orderId } = first.get(reference)!;
      const key = `${reference} ${productId}`;
      const was = back.get(key);
      // a row counts in the units of its own day: a "Boxes" answer given later turns its 3 boxes into 36 pieces
      const moved = Number(quantity) * packFactor(introsAfter(boxes.get(productId)!, createdAt));
      const pieces = Math.round(Math.max(0, (was?.pieces ?? 0) + moved) * 1000) / 1000;
      const cutAt = Number(quantity) > 0 ? createdAt.toISOString() : (was?.cutAt ?? "");
      back.set(key, { orderId, productId, pieces, cutAt });
    }
    return [...back.values()].filter((b) => b.pieces > 0);
  } catch (err) {
    new Logger("PutBack").warn(`put-back read skipped: ${(err as Error)?.message ?? err}`);
    return [];
  }
}
