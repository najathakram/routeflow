import { displayProductName } from "./product-display";
import { codedToastCopy } from "./generic-toast-copy";
import {
  applyBestPromotion,
  computeLineSubtotal,
  countsPieces,
  pieceCountSplit,
  roundMoney,
  unitWords,
} from "@routeflow/pricing";
import type { PromotionRule } from "@routeflow/pricing";
import type { BuyerOrderTemplate, BuyerProduct } from "@/lib/api/buyer";

/**
 * Review figures for a standing-order "Reorder". Mirrors how the server prices a template run
 * (`order-templates.service.ts` createOrderFromTemplate) for the lines it prices from the
 * catalog row: a template qty is a SELLING-UNIT count (a box for a boxed product, bought at
 * the BOX price), the promo context sees the true piece count (qty x unitsPerBox), and the line
 * bills `computeLineSubtotal({ unitPrice, qty, freeUnits })` — the one shared money helper,
 * never `qty * unitPrice` re-derived here. A line marked as a piece count is boxes + pieces at the live
 * box size instead (`pieceCountSplit`, W-3898). A line whose product is not in the buyer's catalog
 * is `unresolved`: it is excluded from the total (never counted as $0) and the sheet says so.
 * The catalog `buyerPrice` already carries the buyer's tier and any remembered above-list price,
 * so the only divergence from the server is promotion stacking on a remembered above-list price.
 * Tax is added by the server when the order is placed, so the total is an ESTIMATE of the
 * subtotal — the same stance as the cart.
 */
export interface ReorderReviewLine {
  id: string;
  name: string;
  unit: string;
  qty: number;
  unresolved: boolean;
  /** Net selling-unit price after the best promotion; null when unresolved. */
  unitPrice: number | null;
  /** Whole selling units made free by a BUY_N_GET_M promotion. */
  freeUnits: number;
  /** Line total; null when unresolved. */
  lineSubtotal: number | null;
}

export interface ReorderReview {
  lines: ReorderReviewLine[];
  subtotal: number;
  unresolvedCount: number;
}

/** Lines the server will actually order: a suspended line is never placed by a manual run. */
export function liveTemplateItems(template: BuyerOrderTemplate): BuyerOrderTemplate["items"] {
  return template.items.filter((i) => !i.suspendedAt);
}

export function priceReorderReview(
  template: BuyerOrderTemplate,
  products: Array<Pick<BuyerProduct, "id" | "buyerPrice" | "category" | "unitsPerBox">>,
  promoRules: PromotionRule[],
): ReorderReview {
  const byId = new Map(products.map((p) => [p.id, p]));
  const lines = liveTemplateItems(template).map((item): ReorderReviewLine => {
    const base = {
      id: item.id,
      name: displayProductName(item.product),
      unit: countsPieces(item) ? unitWords().baseFor(item.qty) : item.product.unit,
      qty: item.qty,
    };
    const product = byId.get(item.productId);
    if (!product) {
      return { ...base, unresolved: true, unitPrice: null, freeUnits: 0, lineSubtotal: null };
    }
    const upb = Number(product.unitsPerBox ?? 0);
    const counted = pieceCountSplit(item, upb);
    const promo = applyBestPromotion(product.buyerPrice, promoRules, {
      productId: item.productId,
      category: product.category ?? null,
      qtyPieces: upb > 1 && !counted ? item.qty * upb : item.qty,
      qtyUnits: counted ? counted.boxes : item.qty,
      ...(counted ?? { boxes: null, pieces: null }),
      unitsPerBox: upb,
    });
    const freeUnits = promo.freeUnits ?? 0;
    return {
      ...base,
      unresolved: false,
      unitPrice: promo.unitPrice,
      freeUnits,
      lineSubtotal: computeLineSubtotal({
        unitPrice: promo.unitPrice,
        qty: item.qty,
        ...(counted && { ...counted, unitsPerBox: upb }),
        freeUnits,
      }),
    };
  });
  const subtotal = roundMoney(lines.reduce((sum, l) => sum + (l.lineSubtotal ?? 0), 0));
  return { lines, subtotal, unresolvedCount: lines.filter((l) => l.unresolved).length };
}

/**
 * State portal limits (spec §4): a placed reorder carries `skipped` (the lines this buyer may not be offered, always
 * present, `[]` when nothing was left out). Null when nothing was skipped.
 */
export function reorderSkippedNote(res: unknown): string | null {
  const skipped = (res as { skipped?: unknown } | null | undefined)?.skipped;
  const n = Array.isArray(skipped) ? skipped.length : 0;
  if (n <= 0) return null;
  return `${n} ${n === 1 ? "item isn't" : "items aren't"} available to you and ${n === 1 ? "was" : "were"} left out.`;
}

const NONE_AVAILABLE = "None of these items are available to you right now.";

/**
 * Every line was restricted: the API answers 400 with that sentence and places nothing. Recognised through the closed
 * known-sentence table (never a raw message read) and shown as-is.
 */
export function reorderNoneAvailable(err: unknown): string | null {
  const status = (err as { response?: { status?: number } } | null)?.response?.status;
  return status === 400 && codedToastCopy(err) === NONE_AVAILABLE ? NONE_AVAILABLE : null;
}
