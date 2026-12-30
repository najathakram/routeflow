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
  const { id, name, parentProductId, parent, unit, unitsPerBox } = p;
  const family = parent && { name: parent.name };
  const whole = p.nameIsWhole && { variantName: p.variantName, nameIsWhole: true };
  return {
    id,
    name,
    parentProductId,
    parent: family,
    unit,
    unitsPerBox,
    ...whole,
  } as TotalsProduct;
}
