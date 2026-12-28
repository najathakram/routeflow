import { HttpException } from "@nestjs/common";
import { OrderStatus, type Prisma } from "@prisma/client";
import type { GoodsStillOut } from "@routeflow/types";
import { findOpenCountConflicts } from "../../inventory/stock-count-seed";
import { orderStockReference } from "../../orders/order-stock";
import { CANCEL_CREDITS_FROM } from "../../orders/order-status-transitions";
import { SHIPPED_STATUSES } from "../../orders/shipment-notifications";
import { bookedOutByProduct } from "../../returns/returns-pieces.util";
import { assertNotAlreadyReturnedInTx } from "./take-back-payments";

/** Orders whose goods are on the shelf although stock has already taken them off. */
const WAITING = ["DRAFT" as const, ...CANCEL_CREDITS_FROM.filter((s) => !SHIPPED_STATUSES.has(s))];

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
  const reopened = !!order?.lineItems.length && WAITING.includes(order.status);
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
  const ids = products.map((p) => p.id);
  try {
    await assertNotAlreadyReturnedInTx(db, order.id, ids);
  } catch (e) {
    if (e instanceof HttpException) return null;
    throw e;
  }
  const waiting = await db.order.findMany({
    where: { status: { in: WAITING }, lineItems: { some: { productId: { in: ids } } } },
    select: { id: true },
  });
  const sold = await db.stockMovement.groupBy({
    by: ["productId"],
    where: {
      productId: { in: ids },
      type: "SALE",
      reference: { in: waiting.map((o) => orderStockReference(o.id)) },
    },
    _sum: { quantity: true },
  });
  const open = await findOpenCountConflicts(db, ids);
  return {
    orderId: order.id,
    orderNumber: order.orderNumber,
    reopened,
    products: products.map((p) => ({
      ...p,
      pieces: booked.get(p.id)!,
      held: 0 - Number(sold.find((s) => s.productId === p.id)?._sum.quantity ?? 0),
      openCount: open.find((c) => c.productId === p.id)?.sessionId ?? null,
    })),
  };
}
