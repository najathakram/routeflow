import { ForbiddenException } from "@nestjs/common";
import {
  decideStaffOverride,
  getTierPrice,
  isSpecialPrice,
  type CustomerLayerPrice,
} from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";

type PricedProduct = { name?: string | null; pricePerUnit: unknown };

/** The pack line's baseline: the customer layer's price when there is one, else the tier price; `decideStaffOverride`'s inputs. */
export function packBaseline(
  product: PricedProduct,
  tier: number,
  layer?: CustomerLayerPrice | null,
) {
  const listPrice = layer?.listPrice ?? Number(product.pricePerUnit);
  return {
    baselinePrice: layer?.price ?? Number(getTierPrice(product, tier)),
    listPrice,
    isSpecialTier: isSpecialPrice(tier, listPrice, layer?.price),
  };
}

/**
 * SA-1034 rule 6: does a typed pack price MOVE off the baseline (more than half a cent)? The same rule and baseline as
 * `decideTierOverride`, asked as a yes/no.
 */
export function packPriceMovesBaseline(
  product: PricedProduct,
  tier: number,
  typedPrice: number,
  layer?: CustomerLayerPrice | null,
): boolean {
  const d = decideStaffOverride({
    overridePrice: typedPrice,
    ...packBaseline(product, tier, layer),
  });
  return d.priceType === "DISCOUNTED" || d.priceType === "MANUAL";
}

/**
 * #2696(c) rule A (SA-558 / 558b / 558d): a staff-typed price on a line priced from the customer's
 * TIER — create, the create auto-merge's new line, substitute — goes through `decideStaffOverride`
 * (@routeflow/pricing, the same function both clients call).
 * `overridden` is true only for a real change (DISCOUNTED / MANUAL); within ½¢ of the tier price the
 * decision is the tier price itself (SPECIAL / STANDARD), no attribution.
 */
export function decideTierOverride(
  product: PricedProduct,
  tier: number,
  overridePrice: number,
  /** S19, flag.units_prices_v2 only: the pack's customer-layer price, the baseline in place of the tier price. */
  layer?: CustomerLayerPrice | null,
) {
  const decision = decideStaffOverride({
    overridePrice,
    ...packBaseline(product, tier, layer),
  });
  // SA-811a R2: the customer's own price above the unit's Retail ladder price is the sticky upsell's twin: MANUAL, but not a
  // staff override (no attribution) when it is only the baseline echoed back.
  if (layer?.aboveList && decision.priceType === "SPECIAL") {
    return { ...decision, priceType: "MANUAL" as const, overridden: false };
  }
  return {
    ...decision,
    overridden: decision.priceType === "DISCOUNTED" || decision.priceType === "MANUAL",
  };
}

export const priceEditRefusal = () =>
  new ForbiddenException({
    code: API_ERROR_CODES.PRICE_EDIT_NOT_PERMITTED,
    message: "You can't change prices. Ask your account admin.",
  });

/** W-2854: a reason belongs to a staff price (or to a line that already carries one), never to a price nobody typed. */
export const takesReason = (line: { priceType?: string | null; overrideReason?: string | null }) =>
  line.priceType === "DISCOUNTED" || line.priceType === "MANUAL" || !!line.overrideReason?.trim();

/** W-2854: the reason of a line whose price did NOT move: a sent one replaces it (empty clears), else it stays. */
export const reasonOnHeldPrice = (
  sent: string | null | undefined,
  line: { priceType?: string | null; overrideReason?: string | null },
): string | null =>
  sent !== undefined && takesReason(line) ? sent?.trim() || null : (line.overrideReason ?? null);

/**
 * POS-5 / SA-1034: the price-edit capability is checked at every override site through this one helper. Each caller
 * computes `priceEditAllowed` as `staffMay(role, "EDIT_LINE_PRICE", deniedGroups)` (create() also takes the counter
 * sale's own value). `false` refuses a REAL price change on a line, pack or unit, with the one 403 — judged against
 * the SERVER price, before the line is written. Sites: price-edit-sites.pin.spec.ts.
 */
export function assertPriceEditAllowed(priceEditAllowed: boolean): void {
  if (!priceEditAllowed) throw priceEditRefusal();
}

/**
 * SA-1034 rule 4: a custom (unlisted) line has no product and no system kind, and its price is whatever the staff
 * member typed. NSF and any other server-priced line carries a `systemKind` and is not this class.
 */
export const isCustomPricedLine = (line: {
  productId?: string | null;
  systemKind?: string | null;
}) => !line.productId && !line.systemKind;

/**
 * SA-1034 rule 4: the custom-line twin of `assertPriceEditAllowed`, with the same 403. Call it at every AUTHORING site
 * with the lines the request writes as new (a resubmitted, unchanged line is no authoring); it refuses before
 * anything is written. Copy sites (merge, template run, convert) never call it. Sites: price-edit-sites.pin.spec.ts.
 */
export function assertCustomPricesAllowed(
  lines: ReadonlyArray<{ productId?: string | null; systemKind?: string | null }>,
  priceEditAllowed: boolean,
): void {
  if (!priceEditAllowed && lines.some(isCustomPricedLine)) throw priceEditRefusal();
}

/** SA-1034: re-exported so an override site computes its capability next to the one helper that checks it. */
export { staffMay } from "../auth/permissions/staff-capabilities";
