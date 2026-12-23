/**
 * #2716c / SA-558c / SA-558d — the order-edit call sites' adapters over THE staff price-override
 * rule, `decideStaffOverride` (@routeflow/pricing): within half a cent of the baseline is not an
 * override; otherwise below list => DISCOUNTED, at or above
 * list => MANUAL, originalPrice = LIST, price rounded to cents. Each arm only chooses its own
 * baseline: the line's STORED price for an existing-line edit (B), the customer's TIER price for a
 * line added during an edit (C) and for a replaceAll line with no stored counterpart. Forward-only:
 * an untouched line keeps its stored type. The only MANUAL stamped here without the shared rule is
 * the unlisted line (no list price exists).
 */
import { PriceType } from "@prisma/client";
import { decideStaffOverride, roundMoney, withinStaffOverrideTolerance } from "@routeflow/pricing";

export interface StaffPricedLine {
  priceType: PriceType;
  unitPrice: number;
  originalPrice: number | null;
  /**
   * SA-811a R2: the customer's own price ABOVE the unit's list, echoed back by staff. It is stored as the sticky upsell's twin
   * (MANUAL, original = list, upsell-redacted) but is NOT a staff override: no attribution.
   */
  layerManual?: true;
}

function decideLine(input: {
  overridePrice: number;
  baselinePrice: number;
  listPrice: number;
  isSpecialTier: boolean;
  /** S19, flag.units_prices_v2 only: the baseline is a customer-layer price above the unit's list (SA-811a R2). */
  aboveList?: boolean;
}): StaffPricedLine {
  const d = decideStaffOverride(input);
  // the ONE shared step: an echoed above-list customer price is SPECIAL by the rule, MANUAL by R2
  return input.aboveList && d.priceType === "SPECIAL"
    ? { ...d, priceType: PriceType.MANUAL, layerManual: true }
    : d;
}

/** True for a genuine override (DISCOUNTED / MANUAL) — drives override attribution. */
export const isOverride = (d: Pick<StaffPricedLine, "priceType" | "layerManual">) =>
  !d.layerManual && (d.priceType === "DISCOUNTED" || d.priceType === "MANUAL");

/**
 * (B) existing-line edit. `null` = the line is untouched (no price sent, or within ½¢ of stored).
 * The baseline is the stored price, but the CLASSIFICATION keeps rule A's tier band (SA-592):
 * a price within ½¢ of the customer's TIER price restores SPECIAL / STANDARD
 * (the result is not an override, see {@link isOverride}; the caller clears the stale reason).
 */
export function decideEditedLinePrice(input: {
  overridePrice: number | null;
  storedPrice: number;
  tierPrice: number;
  listPrice: number;
  isSpecialTier: boolean;
  isUnlisted: boolean;
  aboveList?: boolean;
}): StaffPricedLine | null {
  const { overridePrice, storedPrice } = input;
  if (overridePrice === null || withinStaffOverrideTolerance(overridePrice, storedPrice))
    return null;
  if (input.isUnlisted) {
    return {
      priceType: PriceType.MANUAL,
      unitPrice: roundMoney(overridePrice),
      originalPrice: null,
    };
  }
  const restore = withinStaffOverrideTolerance(overridePrice, input.tierPrice);
  return decideLine({
    ...input,
    overridePrice,
    baselinePrice: restore ? input.tierPrice : storedPrice,
  });
}

/** (C) add-line-during-edit: baseline = the customer's tier price for the product. */
export function decideAddedLinePrice(input: {
  overridePrice: number;
  tierPrice: number;
  listPrice: number;
  isSpecialTier: boolean;
  aboveList?: boolean;
}): StaffPricedLine {
  return decideLine({ ...input, baselinePrice: input.tierPrice });
}

/**
 * replaceAll changed-price arm. With a stored counterpart the baseline is its stored price and an
 * echo (within ½¢) is preserved verbatim (`repriced: false`); with none, the tier price. `repriced`
 * is true only for a genuine override (DISCOUNTED / MANUAL): it drives override attribution.
 */
export function decideReplaceAllLinePrice(input: {
  overridePrice: number;
  existing: { unitPrice: number; priceType: string; originalPrice: number | null } | null;
  tierPrice: number;
  listPrice: number;
  isSpecialTier: boolean;
  aboveList?: boolean;
}): StaffPricedLine & { repriced: boolean; restored?: true } {
  const { existing, overridePrice } = input;
  if (existing && withinStaffOverrideTolerance(overridePrice, existing.unitPrice)) {
    return {
      priceType: existing.priceType as PriceType,
      unitPrice: existing.unitPrice,
      originalPrice: existing.originalPrice,
      repriced: false,
    };
  }
  // SA-592: the tier price typed back on an existing line restores its clean type.
  const restore = !!existing && withinStaffOverrideTolerance(overridePrice, input.tierPrice);
  const d = decideLine({
    overridePrice,
    baselinePrice: existing && !restore ? existing.unitPrice : input.tierPrice,
    listPrice: input.listPrice,
    isSpecialTier: input.isSpecialTier,
    aboveList: input.aboveList,
  });
  return restore ? { ...d, repriced: false, restored: true } : { ...d, repriced: isOverride(d) };
}
