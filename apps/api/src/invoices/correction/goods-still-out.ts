import type { Prisma } from "@prisma/client";
import type { GoodsStillOut } from "@routeflow/types";
import { NOT_MARKED } from "../../inventory/stock-mark";
import { bookedPieces } from "../../orders/order-stock";
import { productDisplayName } from "../../products/product-display-name";
import { DEAD_RETURN_STATUSES } from "../../returns/return-statuses";
import { bookedOutByProduct } from "../../returns/returns-pieces.util";

/** W-3319: what a delivered sale still has booked out once its last invoice is void; null = nothing to say. Moves nothing. */
export async function goodsStillOut(
  db: Prisma.TransactionClient,
  { orderId, status }: { orderId?: string | null; status?: unknown },
): Promise<GoodsStillOut | null> {
  if (status !== "VOID" || !orderId) return null;
  const order = await db.order.findFirst({
    where: { id: orderId, status: "DELIVERED", invoices: { none: { status: { not: "VOID" } } } },
    include: { invoices: true, lineItems: true },
  });
  const firstVoid = await db.auditLog.findFirst({
    where: { action: "invoice.voided", entityId: { in: order?.invoices.map((i) => i.id) ?? [] } },
    orderBy: { createdAt: "asc" },
  });
  if (!order || !firstVoid) return null;
  const booked = await bookedOutByProduct(db, orderId);
  const found = await db.product.findMany({
    where: {
      id: { in: [...booked.keys()].filter((id) => booked.get(id)) },
      // A count or correction since the void wrote what is there: that product is settled.
      stockMovements: {
        none: { type: "ADJUSTMENT", createdAt: { gt: firstVoid.createdAt }, ...NOT_MARKED },
      },
      // On a return of this sale, also one not received yet: receiving it puts the goods back.
      returnItems: {
        none: {
          OR: [{ sourceOrderId: orderId }, { return: { orderId } }],
          return: { status: { notIn: DEAD_RETURN_STATUSES } },
        },
      },
    },
    include: { parent: true },
    orderBy: { name: "asc" },
  });
  // Lines and stock rows differ after a merge or a second take, and a line without its own pack can't be sized once
  // the product has one: the figure is unknown then, so the product isn't named.
  const products = found.filter((p) => {
    const lines = order.lineItems.filter((l) => l.productId === p.id);
    return [p.unitsPerBox, null].every(
      (pack) => Math.abs(bookedPieces(lines, [], pack).before - booked.get(p.id)!) < 0.0005,
    );
  });
  if (products.length === 0) return null;
  return {
    orderId,
    orderNumber: order.orderNumber,
    products: products.map((p) => ({
      id: p.id,
      name: productDisplayName(p, p.parent?.name),
      unit: p.unit,
      unitsPerBox: p.unitsPerBox,
      pieces: booked.get(p.id)!,
    })),
    othersUnknown: found.length > products.length,
  };
}
