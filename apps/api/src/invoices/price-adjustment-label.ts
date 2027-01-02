import type { EntitlementsService } from "../billing/entitlements.service";
import { loadEditCatalog } from "./invoice-edit-plan";
import { loadOverride, priceLineItem } from "./invoice-line-override";
import { lineBeforeMove } from "./invoice-moved-from";

type Reads = Parameters<typeof loadOverride>;

/**
 * W-3195: an adjusted price gets the label it has when typed on the invoice page, so no later order save takes it for the
 * list's. The route says who may adjust, so no permission is read. A failed read or a unit no longer sold stops nothing.
 * Loaded once from the invoice on screen: a bulk press prices that customer and those products only.
 */
export async function adjustedLabel(
  prisma: Reads[0],
  inv: Reads[1] & { items: any[] },
  actor: Reads[3],
  entitlements: EntitlementsService,
): Promise<(tx: any, id: string) => Promise<(item: any, unitPrice: number) => object>> {
  const load = async () => {
    const units = { isStaff: true, prisma, entitlements };
    const cat = await loadEditCatalog(prisma.forTenant(), inv.items, units);
    const by = cat.unitsByProduct;
    const ctx = await loadOverride(prisma, inv, by, actor, "template-run", entitlements);
    return ctx && { ctx, products: cat.productMap };
  };
  const on = actor && (await load().catch(() => undefined));
  return async (tx, id) => {
    const beforeMove = await lineBeforeMove(tx, inv.tenantId, id).catch(() => undefined);
    const ctx = on && { ...on.ctx, beforeMove };
    return (item, unitPrice) => {
      const product = on?.products.get(item.productId);
      const line = { productId: item.productId, unitPrice };
      try {
        return priceLineItem(ctx, line, product, item.unitLabel, item).stamp;
      } catch {
        return {};
      }
    };
  };
}
