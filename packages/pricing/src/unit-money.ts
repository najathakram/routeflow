import { isPackUnitWord } from "./priced-per-label";
import {
  buildLadderView,
  ladderPrice,
  priceSource,
  type LadderViewOptions,
  type LadderViewUnit,
  type PriceTier,
  type UnitRef,
} from "./price-ladder";
import {
  computeMarginFraction,
  costPerSellingUnit,
  isCaseCostSuspect,
  pieceCostFromSellingUnit,
  round4,
  roundMoney,
} from "./pricing";
import type { LadderProduct } from "./unit-levels";
import { unitWords } from "./unit-words";

// W-2207: cost and price side by side, in the unit a product sells in. Storage is unchanged (one cost per
// base unit, prices per selling unit); this file is the ONE place the two meet. Pure and visibility-free:
// the caller decides whether cost and margin are shown (maySeeCost), and passes the piece cost in, so a
// per-location cost later plugs in without a change here.

/** A new piece cost within this fraction of "the last bill x or / the size" reads as the other unit. */
export const UNIT_ASK_TOLERANCE = 0.25;

export interface UnitMoneyRow {
  ref: UnitRef;
  label: string;
  /** Pieces in one of this unit. */
  factor: number;
  price: number;
  /** True when no price was typed for this unit: it is worked out from the order unit's price. */
  priceDerived: boolean;
  /** Cost of one of this unit (piece cost x factor, in cents); null when the piece cost is unknown. */
  cost: number | null;
  /** (price - cost) / price on the unrounded cost; null when price or cost is unknown. */
  margin: number | null;
}

/** One row per unit the product sells in, the order unit first, then largest to smallest. */
export function unitMoneyRows(
  product: LadderProduct,
  units: readonly LadderViewUnit[],
  pieceCost: number | null | undefined,
  tier: PriceTier = 1,
  opts: LadderViewOptions = {},
): UnitMoneyRow[] {
  const view = buildLadderView(product, units, opts);
  // One word source: a legacy piece word ("each") never names a pack of more than one.
  const packWord = unitWords({ packLabel: product.packLabel }).pack.one;
  const rows = view.rows.map((row): UnitMoneyRow => {
    const label =
      row.kind === "pack" && row.factor > 1 && !isPackUnitWord(product.unit, product.packLabel)
        ? packWord
        : row.label;
    const price = ladderPrice(view, row.ref, tier);
    const has = pieceCost != null && Number.isFinite(Number(pieceCost));
    return {
      ref: row.ref,
      label,
      factor: row.factor,
      price,
      priceDerived: priceSource(row, tier) === "auto",
      cost: has ? roundMoney(costPerSellingUnit(Number(pieceCost), row.factor)) : null,
      margin: has ? computeMarginFraction(price, Number(pieceCost), row.factor) : null,
    };
  });
  const first = rows.findIndex((r) => r.ref === view.anchor);
  return first > 0 ? [rows[first], ...rows.slice(0, first), ...rows.slice(first + 1)] : rows;
}

/** A cost typed per unit of `factor` pieces becomes the stored piece cost (4 dp). */
export const costFromLevel = (entered: string, factor: number): number =>
  pieceCostFromSellingUnit(entered, factor);

/** The unit figure that will show back after the 4 dp piece cost is stored ("Saves as"). Differs only for big packs. */
export const savesAs = (entered: string, factor: number): number =>
  roundMoney(costFromLevel(entered, factor) * Math.max(factor, 1));

export interface CostUnitAsk {
  /** The piece cost as the figure was read. */
  asTyped: number;
  /** The piece cost if the figure meant the other unit. */
  alt: number;
}

/**
 * Does a new piece cost look like it was meant in the other unit? The one question rule, for typing and for the import
 * (W-3297). Fires when (a) it is above the price of one piece (`levelPrice` / `factor`, at 4 dp), or (b) it is within
 * UNIT_ASK_TOLERANCE of the last bill's piece cost times or divided by `factor`. A last bill that is itself suspect
 * against the price is ignored. A typed cost is never compared with the current average cost (that is the figure being
 * repaired); the import passes the stored average as its anchor and only listens when `alt` is the smaller figure.
 */
export function costUnitAsk(p: {
  pieceCost: number;
  factor: number;
  levelPrice?: number | null;
  lastReceivePieceCost?: number | null;
}): CostUnitAsk | null {
  const { pieceCost, factor } = p;
  if (!(factor > 1) || !(pieceCost > 0)) return null;
  const asTyped = round4(pieceCost);
  const price = Number(p.levelPrice ?? 0);
  if (price > 0 && asTyped > round4(price / factor)) {
    return { asTyped, alt: pieceCostFromSellingUnit(String(pieceCost), factor) };
  }
  const last = Number(p.lastReceivePieceCost ?? 0);
  if (!(last > 0) || isCaseCostSuspect(last * factor, p.levelPrice)) return null;
  const near = (target: number) => Math.abs(pieceCost - target) <= UNIT_ASK_TOLERANCE * target;
  if (near(last * factor))
    return { asTyped, alt: pieceCostFromSellingUnit(String(pieceCost), factor) };
  if (near(last / factor)) return { asTyped, alt: round4(pieceCost * factor) };
  return null;
}
