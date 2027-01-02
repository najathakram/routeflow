import { flavorLabel } from "@routeflow/pricing";
import type { DisplayProductLike } from "@/lib/product-display";

/** W-2719: the product facts "Total by product" reads off a line. */
export type TotalsProduct = DisplayProductLike & {
  id: string;
  unit?: string | null;
  unitsPerBox?: unknown;
};

/**
 * What a line keeps of the product it was added from, for the count only (never sent). Undefined when
 * the read didn't carry the family fields: unknown, so the block hides rather than splits flavors.
 */
export function totalsProduct(p: any): TotalsProduct | undefined {
  if (!p || p.parentProductId === undefined) return undefined;
  const { id, name, variantName, parentProductId, parent, unit, unitsPerBox } = p;
  const family = parent && { name: parent.name };
  return {
    id,
    name,
    variantName,
    parentProductId,
    parent: family,
    unit,
    unitsPerBox,
    ...(p.nameIsWhole && { nameIsWhole: true }),
  } as TotalsProduct;
}

/** W-4049: ids of the products that would read the same as another one of their family. */
export function twinIds(products: readonly (TotalsProduct | undefined)[], heading?: string) {
  const seen = new Map<string, Set<string>>();
  for (const p of products) {
    const label = p && flavorLabel(p, heading ?? p.parent?.name);
    if (!label) continue;
    const key = `${p.parentProductId}\n${label.toLowerCase()}`;
    seen.set(key, (seen.get(key) ?? new Set<string>()).add(p.id));
  }
  return new Set([...seen.values()].flatMap((ids) => (ids.size > 1 ? [...ids] : [])));
}

/** For drawing only: a line without its family's name shows the full name (`FlavorName`). */
export function withTwins<T extends { product?: TotalsProduct }>(lines: T[]): T[] {
  const twins = twinIds(lines.map((l) => l.product));
  return lines.map((l) =>
    l.product && twins.has(l.product.id) ? { ...l, product: { ...l.product, parent: null } } : l,
  );
}
