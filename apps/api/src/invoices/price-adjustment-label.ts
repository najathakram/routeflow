import type { EntitlementsService } from "../billing/entitlements.service";
import { loadEditCatalog } from "./invoice-edit-plan";
import { loadOverride, priceLineItem } from "./invoice-line-override";

type Reads = Parameters<typeof loadOverride>;

/**
 * W-3195: an adjusted price gets the label it has when typed on the invoice page, so no later order save takes it for the
 * list's. Who may adjust is the route's own rule. A failed read or a unit no longer sold never stops the save.
 */
export async function adjustedLabel(
  prisma: Reads[0],
  inv: Reads[1] & { items: any[] },
  actor: Reads[3],
  entitlements: EntitlementsService,
): Promise<(item: any, unitPrice: number) => object> {
  const load = async () => {
    const units = { isStaff: true, prisma, entitlements };
    const cat = await loadEditCatalog(prisma.forTenant(), inv.items, units);
    const ctx = await loadOverride(prisma, inv, cat.unitsByProduct, actor, "request", entitlements);
    return ctx && { ctx: { ...ctx, priceEditAllowed: true }, productMap: cat.productMap };
  };
  const on = actor && (await load().catch(() => undefined));
  return (item, unitPrice) => {
    if (!on) return {};
    const line = { productId: item.productId, unitPrice };
    const product = on.productMap.get(item.productId);
    try {
      return priceLineItem(on.ctx, line, product, item.unitLabel ?? null, item).stamp;
    } catch {
      return {};
    }
  };
}
