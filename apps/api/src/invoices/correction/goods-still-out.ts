import type { Prisma } from "@prisma/client";
import type { GoodsStillOut } from "@routeflow/types";
import { productDisplayName } from "../../products/product-display-name";
import { DEAD_RETURN_STATUSES } from "../../returns/return-statuses";
import { bookedOutByProduct } from "../../returns/returns-pieces.util";

/** W-3319: what a delivered sale still has booked out once its last invoice is void; null = nothing to say. Moves nothing. */
export async function goodsStillOut(
  db: Prisma.TransactionClient,
  inv: { orderId?: string | null; status?: unknown },
): Promise<GoodsStillOut | null> {
  if (inv.status !== "VOID" || !inv.orderId) return null;
  const orderId = inv.orderId;
  const order = await db.order.findFirst({
    where: { id: orderId, status: "DELIVERED", invoices: { none: { status: { not: "VOID" } } } },
    include: { invoices: true },
  });
  const firstVoid = await db.auditLog.findFirst({
    where: { action: "invoice.voided", entityId: { in: order?.invoices.map((i) => i.id) ?? [] } },
    orderBy: { createdAt: "asc" },
  });
  if (!order || !firstVoid) return null;
  const booked = await bookedOutByProduct(db, orderId);
  const products = await db.product.findMany({
    where: {
      id: { in: [...booked.keys()].filter((id) => booked.get(id)) },
      // A count or correction since the void wrote what is there: that product is settled.
      stockMovements: { none: { type: "ADJUSTMENT", createdAt: { gt: firstVoid.createdAt } } },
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
  };
}
