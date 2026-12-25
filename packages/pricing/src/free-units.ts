/**
 * The free units of an edited order line (W-3129): the API's saves and the web pages' figures before Save both
 * come here. `rescaleBogoFreeUnits` and `isBuyerPricedLine` moved from apps/api/src/orders/buyer-merge-pricing.
 */
import {
  applyBestPromotion,
  normalizeBoxesPieces,
  promotionMatchesProduct,
  type PromoContext,
  type PromotionRule,
} from "./pricing";
import { allocateFreeUnits, linePromoUnits, productPromotionQty } from "./product-promotion-qty";

/** The `PriceType` values these rules read (this package has no Prisma). */
const PriceTypeName = {
  STANDARD: "STANDARD",
  SPECIAL: "SPECIAL",
  PROMO: "PROMO",
  DISCOUNTED: "DISCOUNTED",
  MANUAL: "MANUAL",
} as const;

/**
 * BUY_N_GET_M free units for a line whose QUANTITY changed while its stored
 * (agreed) unitPrice is kept — pending-order merges and every stored-price qty
 * edit. Reusing the sale-time snapshot verbatim is wrong in BOTH directions: a
 * merged (bigger) line loses the units it just earned and bills at full price,
 * and a shrunk line keeps free units it no longer earns (a 12→2 box door edit
 * billed $0.00). Lines that never earned free units return 0 untouched, so no
 * operator/driver line can gain a promo it never had — UNLESS `canEarnNew` says
 * this is a buyer's own consolidation of buyer-priced lines, where the combined
 * quantity must earn what a single cart of the same size would have (3 + 3 boxes
 * under a live buy-5-get-1 = 1 free, not 0).
 *
 * Preference order: re-run the LIVE BUY_N_GET_M rule against the new whole-unit
 * count (exact — `floor(qtyUnits / (N + M)) * M`); if no active rule still
 * covers the product (the promo ended after the sale) rescale the earned
 * snapshot at the rate it was earned at, capped at the snapshot, so an
 * already-agreed discount is never silently revoked by a later qty tweak.
 */
export function rescaleBogoFreeUnits(input: {
  /** Active promo rules (any type — only BUY_N_GET_M ones are consulted). */
  promos: PromotionRule[];
  productId: string | null;
  category: string | null;
  /** The line's stored selling-unit price — BOGO never alters it, so it IS the base. */
  unitPrice: number;
  storedFreeUnits: number | null | undefined;
  /** Whole selling units the snapshot was earned at. */
  oldUnits: number;
  /** Whole selling units after the change. */
  newUnits: number;
  /**
   * Allow a line with NO snapshot to earn free units from the live rule. Only a
   * buyer-driven merge of buyer-priced lines sets this; every staff qty edit and
   * the hourly sweep leave it false, so an operator/driver line is never silently
   * discounted by a customer promo it never had.
   */
  canEarnNew?: boolean;
}): number {
  const stored = Math.max(0, Math.trunc(Number(input.storedFreeUnits ?? 0) || 0));
  if (stored <= 0 && !input.canEarnNew) return 0;
  const newUnits = Math.max(0, Math.trunc(Number(input.newUnits) || 0));
  if (newUnits <= 0) return 0;
  // A line is never entirely free — the buyer always pays the N in every (N + M).
  const ceiling = Math.max(0, newUnits - 1);
  if (input.productId) {
    const ctx: PromoContext = {
      productId: input.productId,
      category: input.category,
      // BUY_N_GET_M reads only qtyUnits; qtyPieces gates QTY_BREAK, which the
      // filtered list below cannot contain.
      qtyPieces: newUnits,
      qtyUnits: newUnits,
    };
    const live = input.promos.filter(
      (p) => p.type === "BUY_N_GET_M" && promotionMatchesProduct(p, ctx),
    );
    if (live.length > 0) {
      return Math.min(ceiling, applyBestPromotion(input.unitPrice, live, ctx).freeUnits);
    }
  }
  const oldUnits = Math.max(0, Math.trunc(Number(input.oldUnits) || 0));
  if (oldUnits <= 0) return 0;
  return Math.min(ceiling, stored, Math.floor((stored * newUnits) / oldUnits));
}

/**
 * Is this line's price the buyer's own (the tier/promo ladder), rather than an
 * operator-set one? Only such a line may EARN BUY_N_GET_M free units it never had
 * when a buyer-driven merge grows its quantity — a MANUAL upsell or a DISCOUNTED
 * override is a deliberate operator price and is never discounted further by a
 * customer promo (same rule as the manual-override branch in updateOrderItems).
 * A missing priceType counts as NOT buyer-priced (money-safe default).
 */
export function isBuyerPricedLine(li: {
  priceType?: string | null;
  overriddenBy?: string | null;
}): boolean {
  return (
    li.overriddenBy == null &&
    (li.priceType === PriceTypeName.STANDARD ||
      li.priceType === PriceTypeName.SPECIAL ||
      li.priceType === PriceTypeName.PROMO)
  );
}

export interface BuyerEditRow {
  /** Caller's handle, the key of the result. */
  key: string;
  productId: string;
  category?: string | null;
  /** The quantity the save will carry: pieces on a box-split row, else selling units. */
  qty: number;
  /** The row's pack: the one a stored box line was SOLD in (W-3100). */
  unitsPerBox?: number | null;
  boxSplit?: boolean;
  /** The row's price as stored (a new row: the catalog's buyer price). */
  unitPrice: number;
  priceType?: string | null;
  originalPrice?: number | null;
  /** The stored line this row edits; absent on a row added now. */
  stored?: { qty: number; units: number; free: number; repacked: boolean };
}

/**
 * The price and free units a CUSTOMER's save of their own order gives each pack row (the API's `priceReplacedLine`):
 * an agreed price stays and takes no deal; every other line is priced again, from its listed price, by today's best
 * promotion, the lines of one product together. A repacked line whose quantity did not move stays as stored.
 */
export function buyerEditPrices(
  rows: ReadonlyArray<BuyerEditRow>,
  promos: ReadonlyArray<PromotionRule>,
): Map<string, { unitPrice: number; freeUnits: number }> {
  const out = new Map<string, { unitPrice: number; freeUnits: number }>();
  const shape = (r: BuyerEditRow) => {
    const upb = Number(r.unitsPerBox ?? 0);
    const split =
      upb > 1 && r.boxSplit ? normalizeBoxesPieces({ qty: r.qty, unitsPerBox: upb }) : null;
    return {
      upb,
      qty: split ? split.qty : r.qty,
      boxes: split ? split.boxes : null,
      pieces: split ? split.pieces : null,
    };
  };
  const agreed = (r: BuyerEditRow) =>
    r.priceType === PriceTypeName.DISCOUNTED || r.priceType === PriceTypeName.MANUAL;
  const priced = rows.filter((r) => !agreed(r));
  const groups = new Map<string, BuyerEditRow[]>();
  for (const r of priced) groups.set(r.productId, [...(groups.get(r.productId) ?? []), r]);
  const shares = new Map<string, number[]>();

  for (const r of rows) {
    const s = shape(r);
    const units = s.boxes ?? s.qty;
    const unmoved = r.stored?.repacked && s.qty === r.stored.qty;
    if (agreed(r) || (unmoved && (groups.get(r.productId)?.length ?? 0) < 2)) {
      const free = !r.stored?.repacked
        ? 0
        : units === r.stored.units
          ? r.stored.free
          : rescaleBogoFreeUnits({
              promos: [...promos],
              productId: r.productId,
              category: r.category ?? null,
              unitPrice: r.unitPrice,
              storedFreeUnits: r.stored.free,
              oldUnits: r.stored.units,
              newUnits: units,
            });
      out.set(r.key, { unitPrice: r.unitPrice, freeUnits: free });
      continue;
    }
    const group = groups.get(r.productId)!;
    const split = group.length > 1;
    const together = split ? productPromotionQty(group.map(shape), s.upb) : null;
    const listed =
      r.priceType === PriceTypeName.PROMO ? (r.originalPrice ?? r.unitPrice) : r.unitPrice;
    const promo = applyBestPromotion(listed, [...promos], {
      productId: r.productId,
      category: r.category ?? null,
      qtyPieces:
        together?.qtyPieces ?? (s.boxes != null ? s.qty : s.upb > 1 ? s.qty * s.upb : s.qty),
      qtyUnits: together?.qtyUnits ?? units,
      boxes: together ? together.boxes : s.boxes,
      pieces: together ? together.pieces : s.pieces,
      unitsPerBox: together ? together.unitsPerBox : s.upb,
    });
    let free = promo.freeUnits;
    if (split) {
      let alloc = shares.get(r.productId);
      if (!alloc) {
        alloc = allocateFreeUnits(
          free,
          group.map((g) => linePromoUnits(shape(g), s.upb)),
        );
        shares.set(r.productId, alloc);
      }
      free = alloc[group.indexOf(r)];
    }
    out.set(r.key, { unitPrice: promo.unitPrice, freeUnits: free });
  }
  return out;
}
