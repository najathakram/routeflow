import type { PrismaService } from "../prisma/prisma.service";
import { assertEditAuthoredPrices, loadEditCatalog } from "./invoice-edit-plan";
import { loadOverride, priceLineItem } from "./invoice-line-override";

/** W-3980: a price adjustment answers as the line edit does for the same prices, before any write. No actor = internal. */
export async function assertAdjustmentPrices(
  { prisma, entitlements }: { prisma: PrismaService; entitlements: any },
  actor: Parameters<typeof loadOverride>[3],
  customerId: string,
  plans: ReadonlyArray<{ inv: { items: any[] }; localMap: ReadonlyMap<string, number> }>,
): Promise<void> {
  const rows = plans.flatMap((p) => p.inv.items.filter((row) => p.localMap.has(row.id)));
  const prices = new Map(plans.flatMap((p) => [...p.localMap]));
  const items = rows.map((row) => ({ ...row, unitPrice: prices.get(row.id)! }));
  const load = { customerId, items };
  const ctx = await loadOverride(prisma, load, new Map(), actor, "request", entitlements);
  if (!ctx || ctx.priceEditAllowed) return;
  const matches = rows.map((row) => ({ row, untouched: false, productChanged: false }));
  assertEditAuthoredPrices(items, matches, ctx);
  const staff = { isStaff: true, prisma, entitlements };
  const catalog = await loadEditCatalog(prisma.forTenant(), items, staff);
  const held = { ...ctx, ladders: catalog.unitsByProduct };
  for (const [i, item] of items.entries())
    priceLineItem(held, item, catalog.productMap.get(item.productId), item.unitLabel, rows[i]);
}
