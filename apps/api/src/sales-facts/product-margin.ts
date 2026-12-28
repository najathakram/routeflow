import { lineMarginAtCost, roundMoney, sumSignedMoney, type LineMargin } from "@routeflow/pricing";
import type { ProductInsightsMargin } from "@routeflow/types";
import { salePiecesOf } from "./sales-facts.rules";
import type { ProductSaleFact } from "./sales-facts.types";

/** Cost of one piece as the line counted it, on its sale day; null when unknown (see `knownPieceCostAt`). */
export type PieceCostLookup = (
  line: Pick<
    ProductSaleFact,
    "issueDate" | "lineCreatedAt" | "boxes" | "pieces" | "unitsPerBox" | "unitLabel"
  >,
) => number | null;

/**
 * W-1498: margin of one sold line. Pieces come from the line's own evidence (`salePiecesOf`),
 * never a qty that may count boxes; null when the pieces or the piece cost are unknown.
 */
export function lineMarginOf(
  f: ProductSaleFact,
  productPackNow: number | null,
  pieceCostAt: PieceCostLookup,
): LineMargin | null {
  return lineMarginAtCost({
    lineTotal: f.subtotal,
    pieces: salePiecesOf(f, productPackNow),
    pieceCost: pieceCostAt(f),
  });
}

/**
 * W-1498: the window's margin over its costed lines; uncosted lines are counted, never guessed. W-2036: the
 * product's landed-cost true-up (`landedCostTrueUp`, same window) is part of the cost of sale, as on the P&L.
 */
export function windowMarginOf(
  facts: ProductSaleFact[],
  productPackNow: number | null,
  pieceCostAt: PieceCostLookup,
  landedCostTrueUp: number,
): ProductInsightsMargin {
  let costedGross = 0;
  let costOfSale = 0;
  let uncostedLines = 0;
  for (const f of facts) {
    const m = lineMarginOf(f, productPackNow, pieceCostAt);
    if (!m) {
      uncostedLines += 1;
      continue;
    }
    costedGross += roundMoney(f.subtotal);
    costOfSale += m.costOfSale;
  }
  const gross = roundMoney(costedGross);
  const cost = sumSignedMoney([roundMoney(costOfSale), landedCostTrueUp]);
  const margin = roundMoney(gross - cost);
  return {
    costedGross: gross,
    costOfSale: cost,
    margin,
    marginFraction: gross > 0 ? Math.round((margin / gross) * 10000) / 10000 : null,
    uncostedLines,
    landedCostTrueUp,
  };
}
