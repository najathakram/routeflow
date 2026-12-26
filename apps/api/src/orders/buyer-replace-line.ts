/**
 * W-3129: the line a full-list save writes for one entry of the list. Moved out of `updateOrderItems` as it was, so the
 * read-only edit preview works out the same line. No query, no write.
 */
import {
  categoryTaxSnapshotOf,
  computeLineSubtotal,
  normalizeBoxesPieces,
  type PromotionRule,
} from "@routeflow/pricing";
import * as keep from "./buyer-replace-keep";
import type { CustomerPriceHistory } from "./customer-price-history-query";
import type { denominationGate } from "./buyer-denomination";
import { stickyFor, type customerPricing } from "./units-prices-v2";

type PriceArgs = Parameters<typeof keep.priceReplacedLine>[0];
type BuyerPc = Awaited<ReturnType<typeof customerPricing>>;

type ReplacedEntry = Parameters<typeof keep.linePackOf>[0] &
  PriceArgs["item"] & { qty: number; notes?: string | null };

export interface ReplacedLineContext {
  held: PriceArgs["held"];
  denom: ReturnType<typeof denominationGate>;
  isBuyerEdit: boolean;
  user: PriceArgs["user"];
  bogoPromos: PromotionRule[];
  splitPromos: PriceArgs["groups"];
  buyerCpMap: BuyerPc["cpMap"];
  buyerDefaultTier: BuyerPc["defaultTier"];
  buyerPc: BuyerPc;
  buyerPromos: PromotionRule[];
  buyerPriceHistory: CustomerPriceHistory | Record<string, never>;
  buyerCategoryMap: ReadonlyMap<string, any>;
}

export function replacedLineData(item: ReplacedEntry, product: any, ctx: ReplacedLineContext) {
  const {
    held,
    denom,
    isBuyerEdit,
    user,
    bogoPromos,
    splitPromos,
    buyerCpMap,
    buyerDefaultTier,
    buyerPc,
    buyerPromos,
    buyerPriceHistory,
    buyerCategoryMap,
  } = ctx;
  // Row 355: pack vs pieces per LINE, from its own unit fields (`piecesDenominated`).
  const upb = keep.linePackOf(item, held, product.unitsPerBox); // W-3100: the line's own
  const shouldSplit = upb > 1 && denom.isPieces(item);
  // SA-601 / #2780 (PACK ONLY): a PLAIN buyer qty (no boxes/pieces/unitLabel) naming no line
  // (SA-1118, under namesLines; legacy: a product NEW to the order) is the DEFAULT SELLING
  // UNIT (the pack: qty N = N packs), exactly as create() stores it. It falls through
  // to the box-unaware branch below (qty as selling units, boxes/pieces/unitsPerBox
  // null). An explicit boxes/pieces (clause above) still wins.
  const split = shouldSplit ? normalizeBoxesPieces({ qty: item.qty, unitsPerBox: upb }) : null;
  const boxes = split ? split.boxes : null;
  const pieces = split ? split.pieces : null;
  const qty = split ? split.qty : item.qty;
  // P5-04: buyers get their tier price + best active promotion. The
  // QTY_BREAK threshold is measured in PIECES: split.qty when re-split, else
  // box-count × unitsPerBox for boxed selling-unit lines, else the piece qty.
  // A DRIVER's list too (B1036), but a re-listed line keeps its stored price (priceReplacedLine).
  // B661-sweep: box-unaware multiply, converts to regulatedUnitBasis in a follow-up PR.
  const qtyPieces = split ? split.qty : upb > 1 ? item.qty * upb : item.qty;
  // BUY_N_GET_M threshold: whole SELLING units (boxes for a boxed line,
  // pieces otherwise) — mirrors create()'s qtyUnits derivation.
  const qtyUnits = boxes != null ? boxes : qty;
  const { priced, stamp } = keep.priceReplacedLine({
    product,
    item: item as typeof item & { productId: string },
    held,
    isBuyerEdit,
    user, // B1036: a DRIVER's list too: tier price, but a re-listed line keeps its stored one
    bogoPromos,
    groups: splitPromos,
    tier: buyerCpMap.get(item.productId) ?? buyerDefaultTier,
    layer: buyerPc.layer(product),
    buyerPromos,
    qtyPieces,
    qtyUnits,
    stickyPrice: stickyFor(buyerPriceHistory[item.productId], product),
    denomination: { boxes, pieces, unitsPerBox: upb },
  });
  return {
    productId: item.productId,
    qty,
    unitPrice: priced.unitPrice,
    subtotal: computeLineSubtotal({
      unitPrice: priced.unitPrice,
      qty,
      boxes,
      pieces,
      unitsPerBox: upb,
      freeUnits: priced.freeUnits,
    }),
    boxes,
    pieces,
    // Snapshot the sale-time box size on box-split lines (see create()).
    unitsPerBox: boxes != null && upb > 1 ? upb : null,
    originalPrice: priced.originalPrice,
    priceType: priced.priceType,
    ...stamp,
    // BUY_N_GET_M sale-time snapshot; null for every other line.
    promoFreeUnits: priced.freeUnits > 0 ? priced.freeUnits : null,
    status: "PENDING",
    notes: item.notes,
    // Snapshot the regulated category so an edited-in line invoices/ledgers
    // correctly (mirrors orders.service.create; spec §7).
    trackedCategoryId: product.trackedCategoryId ?? null,
    // RF-3: reporting-only subcategory snapshot (mirrors trackedCategoryId).
    trackedSubcategoryId: product.trackedSubcategoryId ?? null,
    // B297 (SA-098a): a fresh/re-created line is a new sale — stamp the rate
    // trio from the live category, never leave it null (recompute only ever
    // fixes the amount, never the trio).
    ...categoryTaxSnapshotOf(
      product.trackedCategoryId ? (buyerCategoryMap.get(product.trackedCategoryId) ?? null) : null,
    ),
  };
}
