import { roundMoney, type LadderProduct } from "@routeflow/pricing";

/** OD-3: pinned equal to `UNIT_UNKNOWN_TEXT` in packages/types by item-suggest.spec (no runtime import from the package). */
export const UNIT_UNKNOWN_TEXT = "unit unknown";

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

/**
 * The pre-fill for the unit box (OD-3): the file's price against the product's case price, then its piece price, else
 * the owner's default that a boxed product means cases. Takes the units module's ladder product (asLadderProduct), so
 * no pack is read off a live product here. A suggestion for a person to confirm, never stored unconfirmed.
 */
export function suggestUnit(input: {
  sourcePrice: number | null;
  ladder: LadderProduct | null;
  boxed: boolean;
}): string | null {
  const { sourcePrice, ladder, boxed } = input;
  if (!ladder) return null;
  const pack = ladder.packLabel?.trim() || "Case";
  const casePrice = Number(ladder.pricePerUnit);
  if (sourcePrice !== null) {
    const price = roundMoney(sourcePrice);
    if (price === roundMoney(casePrice)) return pack;
    const pieces = ladder.unitsPerBox ?? 0;
    if (pieces > 1 && price === roundMoney(casePrice / pieces)) {
      return ladder.baseUnitLabel?.trim() || "Piece";
    }
  }
  return boxed ? pack : null;
}
