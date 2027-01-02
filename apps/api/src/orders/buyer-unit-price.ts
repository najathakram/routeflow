/**
 * W-2968: today's price of a buyer's Case line, which a LOWERED count gets (W-2973: a raised one keeps its own when that
 * is lower; one number can't say both, so the page asks `items/total` for the change itself). Worked out by the writer that saves it
 * (`buildUnitLine`, one unit, the line's own unit and pack). Read-only; only this one number is added.
 */
import { Logger } from "@nestjs/common";
import { resolveLineUnits } from "../products/line-units";
import { isUnitAwareLine } from "./unit-aware-guard";
import { buildUnitLine, categoryTaxForLine, loadUnitLadders } from "./unit-line-build";
import { customerPricing } from "./units-prices-v2";
import type { OrdersService } from "./orders.service";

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
