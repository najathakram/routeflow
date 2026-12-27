import { billLineUnit, costPerSellingUnit, isCaseCostSuspect } from "@routeflow/pricing";
import { displayProductName } from "@/lib/product-display";

/**
 * A picked product's case size and case cost for a bill line. `averageCost` is per PIECE and a boxed
 * product's bill line is priced per CASE, so the case cost is average x pieces per box (receive() divides
 * it back by the pack). Null when the product has no case size: the caller keeps the line as it is.
 */
export function caseCostPrefill(p: {
  averageCost?: string | number | null;
  standardCost?: string | number | null;
  unitsPerBox?: number | null;
  /** Price of one selling unit (a box when boxed): the sanity check for a stored average that is a box cost. */
  pricePerUnit?: string | number | null;
}): { packSize: number; unitCost: string } | null {
  const upb = Math.trunc(Number(p.unitsPerBox ?? 0));
  if (!(upb > 1)) return null;
  const perPiece = Number(p.averageCost ?? p.standardCost ?? 0);
  const caseCost = costPerSellingUnit(perPiece, upb);
  // Above 2x the box price the average is really a box cost: leave the cost blank, never 5x it (W-2135).
  const blank = !(perPiece > 0) || isCaseCostSuspect(caseCost, Number(p.pricePerUnit ?? 0));
  return { packSize: upb, unitCost: blank ? "" : caseCost.toFixed(4) };
}

/** The 2x rule blanked a positive case cost (a costless product is blank for another reason): the bill line says so. */
const suspectBlank = (p: Parameters<typeof caseCostPrefill>[0]) =>
  caseCostPrefill(p)?.unitCost === "" && Number(p.averageCost ?? p.standardCost ?? 0) > 0;

/**
 * Prefill for a product picked on a bill line: COST-side truth, never the selling price. A row the
 * operator touched (typed a cost or Pcs/case, or loaded from a saved bill) keeps its own cost and pack
 * and changes only the product, so a cost is never re-read in another unit. An untouched row takes the
 * product's fill in full: pack and cost together, a blank pack for a 1-per-box product (W-2135 S3).
 */
export function linePrefillFor(
  p: { id: string; name: string } & Parameters<typeof caseCostPrefill>[0],
  row: { touched?: boolean },
): {
  productId: string;
  description: string;
  packSize?: string;
  unitCost?: string;
  suspectCost?: boolean;
} {
  const patch = { productId: p.id, description: p.name };
  if (row.touched) return patch;
  const boxed = caseCostPrefill(p);
  const piece = pieceCost(p);
  return {
    ...patch,
    packSize: boxed ? String(boxed.packSize) : "",
    unitCost: boxed?.unitCost ?? piece,
    suspectCost: suspectBlank(p),
  };
}

/**
 * W-3265 swap: an exact code takes over from the product first picked by name. What that pick filled
 * is judged anew; what was typed since stays. A row the pick did not fill keeps its cost and pack.
 */
export function swapPrefill(
  product: Parameters<typeof linePrefillFor>[0],
  from: Parameters<typeof linePrefillFor>[0],
  row: { filled?: boolean; unitCost: string; packSize: string },
) {
  const was = row.filled ? linePrefillFor(from, {}) : undefined;
  const fill = linePrefillFor(product, { touched: !was });
  if (was && row.unitCost !== was.unitCost) fill.unitCost = row.unitCost;
  if (was && row.packSize !== was.packSize) fill.packSize = row.packSize;
  return fill;
}

/**
 * A picked product on a scan-review line. The price and the unit stay the invoice's: `packSize` is set
 * only when an exact-code swap (W-3265) replaces the case size the name pick filled and Boxes was
 * tapped in between. A case size typed or read from the invoice stays.
 */
export function scanPickPatch(
  item: { ppbDraft?: number | null; packSize?: number | null; ppbArmed?: boolean },
  productId: string,
  product: Parameters<typeof displayProductName>[0] & { unitsPerBox?: number | null },
  swapped?: boolean,
) {
  const catalogUnitsPerBox =
    product.unitsPerBox && product.unitsPerBox > 1 ? product.unitsPerBox : null;
  const refill = !!swapped && !!item.ppbArmed;
  return {
    productId,
    // "<Parent> - <Variant>", so the bill line reads on its own (PR #44).
    description: displayProductName(product),
    // A changed product invalidates a split in progress and is no longer "remembered".
    splits: undefined,
    matchSource: null,
    packChoice: undefined,
    ppbError: undefined,
    catalogUnitsPerBox,
    // The Boxes draft comes from the catalog only when the line has none of its own.
    ppbDraft: (refill ? null : (item.ppbDraft ?? item.packSize)) ?? catalogUnitsPerBox,
    ppbArmed: refill || (!swapped && item.ppbDraft == null && !item.packSize),
    ...(refill && item.packSize ? { packSize: catalogUnitsPerBox } : {}),
  };
}

/** Per-piece average (standard cost when there is none), 4 places, or "". */
export const pieceCost = (p: Parameters<typeof caseCostPrefill>[0]) => {
  const n = Number(p.averageCost ?? p.standardCost ?? 0);
  return n > 0 ? n.toFixed(4) : "";
};

/** A saved line's Pcs/case box: its case size, "1" for a stated "by the piece", else blank. */
export const savedPackBox = (item: Parameters<typeof billLineUnit>[0]) => {
  const unit = billLineUnit(item);
  return unit.boxed ? String(unit.factor) : Number(item.packSize) === 1 ? "1" : "";
};

/** What Save sends of the case size: one above 1, or a stated 1 so the answer stays. */
export const packToSend = (pack: number, row: { packSize: string }) =>
  pack > 1 || Number(row.packSize) === 1 ? { packSize: pack } : {};

/**
 * The New-bill line update for a picked or just-created product, through `linePrefillFor`. A line that
 * states its own unit (a PO lot) starts over: its label, pack and cost belonged to the old product.
 */
export function pickLineUpdate(
  p: { id: string; name: string; unit: string } & Parameters<typeof caseCostPrefill>[0],
  row: {
    touched?: boolean;
    unitLabel?: string;
    unit?: string;
    productId?: string;
    unitCost?: string;
    packSize?: number;
  },
): {
  productId: string;
  description: string;
  unit: string;
  unitCost?: string;
  packSize?: number;
  suspectCost?: boolean;
} {
  // Same product re-picked on a PO lot line: the PO's own case cost and pack stay (W-2140).
  if (row.unitLabel && row.productId === p.id) {
    return {
      productId: p.id,
      description: p.name,
      unit: row.unit ?? p.unit,
      ...(row.unitCost != null ? { unitCost: row.unitCost } : {}),
      ...(row.packSize != null ? { packSize: row.packSize } : {}),
    };
  }
  const patch = linePrefillFor(p, { touched: row.touched && !row.unitLabel });
  const { packSize, ...rest } = patch;
  return {
    ...rest,
    unit: p.unit,
    ...("packSize" in patch ? { packSize: packSize ? Number(packSize) : undefined } : {}),
  };
}

/**
 * A scanned product on the New bill: a distinct piece code adds a piece line; a case code or a shared code
 * adds a case line (a picker tap). A scan counts up only a line of the same unit (`existing`, else -1);
 * another unit is a new line (`fresh`).
 */
export function scanTarget(
  p: { id: string; unit: string } & Parameters<typeof caseCostPrefill>[0],
  rows: Array<{ productId: string; packSize?: number; unitLabel?: string }>,
) {
  const levels = (p as { scanMatch?: { levels?: string[] } }).scanMatch?.levels ?? [];
  const boxed = levels.includes("UNIT") && !levels.includes("BOX") ? null : caseCostPrefill(p);
  const pack = boxed?.packSize ?? 1;
  const existing = rows.findIndex(
    (r) => r.productId === p.id && !r.unitLabel && Math.max(1, r.packSize ?? 1) === pack,
  );

  const fresh = {
    unit: p.unit,
    qty: "1",
    unitCost: boxed?.unitCost ?? pieceCost(p),
    ...(boxed ? { packSize: boxed.packSize } : {}),
    ...(boxed && suspectBlank(p) ? { suspectCost: true } : {}),
  };
  return { existing, fresh };
}
