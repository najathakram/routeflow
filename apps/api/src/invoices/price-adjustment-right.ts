import type { JwtPayload } from "../auth/jwt-payload.interface";
import type { PrismaService } from "../prisma/prisma.service";
import { assertEditAuthoredPrices, loadEditCatalog } from "./invoice-edit-plan";
import { loadOverride, priceLineItem } from "./invoice-line-override";

/** W-3980: a price adjustment answers as the line edit does for the same prices, before any write. No actor = internal. */
export async function assertAdjustedPrices(
  ask: { prisma: PrismaService; entitlements: any; actor?: JwtPayload; customerId: string },
  lines: any[],
  prices: ReadonlyMap<string, number>,
): Promise<void> {
  const rows = lines.filter((row) => prices.has(row.id));
  const items = rows.map((row) => ({ ...row, unitPrice: prices.get(row.id)! }));
  const { prisma, actor, entitlements } = ask;
  const of = { customerId: ask.customerId, items };
  const ctx = await loadOverride(prisma, of, new Map(), actor, "request", entitlements);
  if (!ctx || ctx.priceEditAllowed) return;
  const matches = rows.map((row) => ({ row, untouched: false, productChanged: false }));
  assertEditAuthoredPrices(items, matches, ctx);
  const catalog = await loadEditCatalog(prisma.forTenant(), items, { ...ask, isStaff: true });
  const held = { ...ctx, ladders: catalog.unitsByProduct };
  for (const [i, item] of items.entries())
    priceLineItem(held, item, catalog.productMap.get(item.productId), item.unitLabel, rows[i]);
}
