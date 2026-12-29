import type { Prisma } from "@prisma/client";
import { OPEN_COUNT_STATUSES } from "../inventory/stock-count-commit";

/** Rows of orders, their invoices and their returns. Any other row, also of a kind made later, may have touched the shelf. */
const OF_ORDERS = /^(SALE ORDER:|RETURN RET-)/;

/**
 * W-3410: the pieces deleting a refused order gives back, per product. Never more than its own stock rows took: a merge
 * moves no rows, and a box size answered later changes what a line says. Nothing at all, as before W-3410, when since the
 * goods left anything but orders and returns touched the product (a typed figure, also one that fits, a file, an Add, a
 * delivery, a split) or an open count holds it: the goods may be in the stock already. Call it under the products' lock.
 */
export async function refusedGiveBack(
  tx: Prisma.TransactionClient,
  orderReference: string,
  wanted: ReadonlyMap<string, number>,
): Promise<Map<string, number>> {
  const productId = { in: [...wanted.keys()] };
  const own = await tx.stockMovement.findMany({
    where: { productId, type: "SALE", reference: orderReference },
    orderBy: { createdAt: "asc" },
  });
  const createdAt = { gte: own[0]?.createdAt ?? new Date() };
  const rows = await tx.stockMovement.findMany({ where: { productId, createdAt } });
  const fits = await tx.auditLog.findMany({
    where: { action: "stock.counted", entityType: "Product", entityId: productId, createdAt },
  });
  const lines = await tx.stockCountLine.findMany({
    where: { productId, session: { status: { not: "DISCARDED" } } },
    include: { session: { select: { status: true } } },
  });

  const out = new Map<string, number>();
  for (const [id, pieces] of wanted) {
    const mine = own.filter((r) => r.productId === id);
    const took = Math.round(mine.reduce((n, r) => n - Number(r.quantity), 0) * 1000) / 1000;
    const left = mine[0]?.createdAt;
    const unsure =
      !left ||
      rows.some(
        (r) =>
          r.productId === id && r.createdAt >= left && !OF_ORDERS.test(`${r.type} ${r.reference}`),
      ) ||
      fits.some((a) => a.entityId === id && a.createdAt >= left) ||
      lines.some(
        (l) =>
          l.productId === id &&
          (l.updatedAt >= left || OPEN_COUNT_STATUSES.some((open) => open === l.session.status)),
      );
    out.set(id, unsure ? 0 : Math.max(0, Math.min(pieces, took)));
  }
  return out;
}
