import { resolveLadderLevel, unitNameKey } from "@routeflow/pricing";
import { loadUnitLadders, requestsUnit } from "../../orders/unit-line-build";
import { asLadderProduct } from "../../products/line-units";

/**
 * W-3151: the sent sale's rows now sold by something else. A level's size in pieces, from the server's ladder; null for a
 * unit row back on the plain pack (sent with a blank unit). Anything else is absent, and gets today's answer.
 */
export type UnitChanges = ReadonlyMap<string, number | null>;

export async function loadUnitChanges(
  db: any,
  rows: ReadonlyArray<{
    id: string;
    orderItemId?: string | null;
    productId?: string | null;
    unitLabel?: string | null;
  }>,
  items: ReadonlyArray<{ id?: string; productId?: string | null; unitLabel?: string | null }>,
): Promise<UnitChanges> {
  const changed = items.flatMap((it) => {
    const row = rows.find((r) => r.id === it.id);
    if (!row?.orderItemId || !row.productId || it.unitLabel === undefined) return [];
    if (it.productId && it.productId !== row.productId) return []; // another product is a new line
    if (unitNameKey(it.unitLabel ?? "") === unitNameKey(row.unitLabel ?? "")) return [];
    return [{ row: row as typeof row & { productId: string }, it }];
  });
  const sizes = new Map<string, number | null>();
  if (changed.length === 0) return sizes;
  const ids = changed.filter((c) => requestsUnit(c.it)).map((c) => c.row.productId);
  const ladders = await loadUnitLadders(db, ids);
  const products: any[] = ids.length
    ? await db.product.findMany({ where: { id: { in: ids } } })
    : [];
  for (const { row, it } of changed) {
    if (!requestsUnit(it)) {
      sizes.set(row.id, null);
      continue;
    }
    const product = products.find((p) => p.id === row.productId);
    if (!product) continue;
    try {
      const level = resolveLadderLevel(
        asLadderProduct(product),
        ladders.get(row.productId) ?? [],
        it.unitLabel,
      );
      if (level.kind === "level") sizes.set(row.id, level.factorToBase);
    } catch {
      // not a unit of this product: the save refuses it as it did
    }
  }
  return sizes;
}
