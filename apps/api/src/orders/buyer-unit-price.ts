import { Logger } from "@nestjs/common";
import { resolveLineUnits } from "../products/line-units";
import { isStoredOverride } from "./buyer-replace-keep";
import { isUnitAwareLine } from "./unit-aware-guard";
import { buildUnitLine, categoryTaxForLine, loadUnitLadders } from "./unit-line-build";
import { customerPricing } from "./units-prices-v2";
import type { OrdersService } from "./orders.service";

/**
 * W-3129: whether the customer's save may put a deal on each line, by the save's own rule (`isStoredOverride`), and the
 * product's category, which a deal can name. Only the yes/no leaves: never the reason, who set the price or the list price.
 */
export async function addDealFacts<T extends object>(svc: OrdersService, order: T): Promise<T> {
  const lines = (order as { lineItems?: any[] }).lineItems ?? [];
  if (!lines.length) return order;
  try {
    const stored = await svc.prisma.forTenant().orderItem.findMany({
      where: { id: { in: lines.map((l) => l.id) } },
      select: {
        id: true,
        unitLabel: true,
        priceType: true,
        overrideReason: true,
        product: { select: { category: true } },
      },
    });
    for (const line of lines) {
      const held = stored.find((s) => s.id === line.id);
      if (!held) continue;
      line.earnsDeals = !held.unitLabel && !isStoredOverride(held);
      line.category = held.product?.category ?? null;
    }
  } catch (e) {
    // the order must still load; the page then keeps the free units already earned
    new Logger("buyerDealFacts").warn(`could not read the deal facts: ${(e as Error).message}`);
  }
  return order;
}

/**
 * W-2968: the price a buyer's Case line gets if its count changes, worked out by the writer that saves it
 * (`buildUnitLine`, one unit, the line's own unit and pack). Read-only; only this one number is added.
 */
export async function addChangedUnitPrices<T extends object>(
  svc: OrdersService,
  customerId: string,
  order: T,
): Promise<T> {
  // only next to a price the answer already carries
  const lines = ((order as { lineItems?: any[] }).lineItems ?? []).filter(
    (l) => isUnitAwareLine(l) && l.unitPrice != null,
  );
  if (!lines.length) return order;
  // the order must still load; the page then shows the stored price
  const warn = (e: unknown) =>
    new Logger("buyerUnitPrice").warn(`could not work out a Case price: ${(e as Error).message}`);
  try {
    const db = svc.prisma.forTenant();
    const stored = await db.orderItem.findMany({ where: { id: { in: lines.map((l) => l.id) } } });
    const ids = stored.map((l) => l.productId).filter((id): id is string => !!id);
    const [products, ladders, customer, rows] = await Promise.all([
      db.product.findMany({ where: { id: { in: ids } } }),
      loadUnitLadders(db, ids),
      db.customer.findFirst({ where: { id: customerId }, select: { pricingTier: true } }),
      db.customerPrice.findMany({ where: { customerId, productId: { in: ids } } }),
    ]);
    const pc = await customerPricing(svc, customerId, ids, customer, rows);
    for (const line of lines) {
      // per line: one line that cannot be priced leaves the others their number
      try {
        const held: any = stored.find((s) => s.id === line.id);
        const product: any = products.find((p) => p.id === held?.productId);
        if (!product) continue;
        const units = ladders.get(product.id) ?? [];
        const item = { productId: product.id, unitLabel: held.unitLabel, qty: 1 };
        const resolved = resolveLineUnits(product, units, item, held);
        line.changedUnitPrice = Number(
          buildUnitLine({
            product,
            units,
            resolved,
            item,
            tier: pc.cpMap.get(product.id) ?? pc.defaultTier,
            customerLayer: pc.layer(product, resolved.unitLabel as string),
            taxFor: (qty, sub) => categoryTaxForLine(null, qty, sub),
            position: 0,
            tenantId: null,
            stored: held,
            existing: held,
            repriceTierOnQtyOnly: true,
          }).unitPrice,
        );
      } catch (e) {
        warn(e);
      }
    }
  } catch (e) {
    warn(e);
  }
  return order;
}
