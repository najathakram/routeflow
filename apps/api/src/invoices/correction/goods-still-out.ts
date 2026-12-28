import { HttpException } from "@nestjs/common";
import { OrderStatus, type Prisma } from "@prisma/client";
import type { GoodsStillOut } from "@routeflow/types";
import { CANCEL_CREDITS_FROM } from "../../orders/order-status-transitions";
import { SHIPPED_STATUSES } from "../../orders/shipment-notifications";
import { bookedOutByProduct } from "../../returns/returns-pieces.util";
import { assertNotAlreadyReturnedInTx } from "./take-back-payments";

/** A delivered order set back to one of these hasn't gone out again. */
const SET_BACK = ["DRAFT", ...CANCEL_CREDITS_FROM.filter((s) => !SHIPPED_STATUSES.has(s))];

/** W-3319: what a delivered sale still has booked out once its last invoice is void; null = nothing to say. Moves nothing. */
export async function goodsStillOut(
  db: Prisma.TransactionClient,
  inv: { orderId?: string | null; status?: unknown },
): Promise<GoodsStillOut | null> {
  if (inv.status !== "VOID" || !inv.orderId) return null;
  const order = await db.order.findFirst({
    where: { id: inv.orderId, invoices: { none: { status: { not: "VOID" } } } },
    include: { invoices: true, lineItems: { where: { deliveredQty: { gt: 0 } } } },
  });
  const reopened = !!order?.lineItems.length && SET_BACK.includes(order.status);
  if (!order || !(reopened || order.status === "DELIVERED")) return null;
  const firstVoid = await db.auditLog.findFirst({
    where: { action: "invoice.voided", entityId: { in: order.invoices.map((i) => i.id) } },
    orderBy: { createdAt: "asc" },
  });
  const booked = await bookedOutByProduct(db, order.id);
  const products = await db.product.findMany({
    where: {
      id: { in: [...booked.keys()].filter((id) => booked.get(id)) },
      // A count or correction since the void wrote what is there: that product is settled.
      stockMovements: { none: { type: "ADJUSTMENT", createdAt: { gt: firstVoid?.createdAt } } },
    },
    select: { id: true, name: true, unit: true, unitsPerBox: true },
    orderBy: { name: "asc" },
  });
  if (!firstVoid || products.length === 0) return null;
  try {
    await assertNotAlreadyReturnedInTx(
      db,
      order.id,
      products.map((p) => p.id),
    );
  } catch (e) {
    if (e instanceof HttpException) return null;
    throw e;
  }
  return {
    orderId: order.id,
    orderNumber: order.orderNumber,
    reopened,
    products: products.map((p) => ({ ...p, pieces: booked.get(p.id)! })),
  };
}
