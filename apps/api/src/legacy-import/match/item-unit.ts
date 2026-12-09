import { roundMoney } from "@routeflow/pricing";
import { UNIT_UNKNOWN_TEXT } from "@routeflow/types/api/legacy-item-review";

/** OD-3: a unit is known only when a person confirmed a non-blank label. Nothing is parsed from a description. */
export function confirmedUnit(label: string | null | undefined): {
  unitLabel: string | null;
  unitKnown: boolean;
} {
  const unitLabel = label?.trim() ? label.trim() : null;
  return { unitLabel, unitKnown: unitLabel !== null };
}

/** What every screen and report shows for the unit of a source item. */
export function unitText(label: string | null | undefined): string {
  return confirmedUnit(label).unitLabel ?? UNIT_UNKNOWN_TEXT;
}

export interface UnitProduct {
  pricePerUnit: number;
  unitsPerBox: number | null;
  baseUnitLabel: string | null;
  packLabel: string | null;
}

/**
 * The pre-fill for the unit box (OD-3): the file's price against the product's case price, then against its piece price,
 * else the owner's default that a boxed product means cases. A suggestion for a person to confirm, never stored unconfirmed.
 */
export function suggestUnit(input: {
  sourcePrice: number | null;
  product: UnitProduct | null;
  boxed: boolean;
}): string | null {
  const { sourcePrice, product, boxed } = input;
  if (!product) return null;
  const pack = product.packLabel?.trim() || "Case";
  if (sourcePrice !== null) {
    const price = roundMoney(sourcePrice);
    if (price === roundMoney(product.pricePerUnit)) return pack;
    if (product.unitsPerBox && product.unitsPerBox > 1) {
      if (price === roundMoney(product.pricePerUnit / product.unitsPerBox)) {
        return product.baseUnitLabel?.trim() || "Piece";
      }
    }
  }
  return boxed ? pack : null;
}
