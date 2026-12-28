import { billLineUnit, costPerSellingUnit, isCaseCostSuspect } from "@routeflow/pricing";
import type { useLastPrices } from "@/lib/api/vendor-bills";
import { displayProductName } from "@/lib/product-display";
import type { CaseRow } from "@/app/(dashboard)/vendor-bills/_components/CasePackHint";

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
 * With only the pack typed the cost is RouteFlow's: it follows another product, for that pack (W-3287);
 * a tapped pack leaves with its product (`tappedPackLeaves`), so that price is for one piece.
 */
export function linePrefillFor(
  p: { id: string; name: string } & Parameters<typeof caseCostPrefill>[0],
  row: FilledRow & { touched?: boolean; productId?: string },
): {
  productId: string;
  description: string;
  packSize?: string;
  unitCost?: string;
  suspectCost?: boolean;
} {
  const patch = { productId: p.id, description: p.name };
  if (row.touched) {
    // `false` is said by a fill; anything less may be typed.
    const ours =
      row.costTyped === false && !row.orderCost && !!row.unitCost && row.productId !== p.id;
    return ours && onePiece(p) > 0 && !suspectBlank(p)
      ? { ...patch, unitCost: costForPack(p, row.packTapped ? undefined : row.packSize) }
      : patch;
  }
  const boxed = caseCostPrefill(p);
  const piece = pieceCost(p);
  return {
    ...patch,
    packSize: boxed ? String(boxed.packSize) : "",
    unitCost: boxed?.unitCost ?? piece,
    suspectCost: suspectBlank(p),
  };
}

/** What decides whose a line's cost is, and for which pack. */
type FilledRow = {
  unitCost?: string;
  packSize?: number | string;
  packTapped?: boolean;
  costTyped?: boolean;
  orderCost?: boolean;
};

/** The unrounded cost of one piece. */
const onePiece = (p: Parameters<typeof caseCostPrefill>[0]) =>
  Number(p.averageCost ?? p.standardCost ?? 0);

/** Pcs/case as a number: blank is 1. */
const packOf = (packSize?: number | string) => Math.max(Math.trunc(Number(packSize) || 0), 1);

const costForPack = (p: Parameters<typeof caseCostPrefill>[0], packSize?: number | string) =>
  costPerSellingUnit(onePiece(p), packOf(packSize)).toFixed(4);

/** The "n pieces" tap on a case line (W-3180). A typed cost, an order's or a blank one never changes. */
export function toPieces(
  row: FilledRow & { suspectCost?: boolean } & Pick<CaseRow, "lastCost">,
  product: Parameters<typeof caseCostPrefill>[0],
) {
  const unitCost = row.lastCost?.was ?? row.unitCost ?? "";
  // An average that is really a case cost (the 2x rule) is no piece cost to multiply back.
  const keep = row.costTyped || row.orderCost || unitCost === "" || suspectBlank(product);
  return {
    packSize: 1,
    packTapped: true,
    unitCost: keep ? unitCost : pieceCost(product),
    suspectCost: false,
    casesWas: {
      packSize: Math.trunc(Number(row.packSize) || 0),
      packTapped: row.packTapped,
      suspectCost: row.suspectCost,
      piece: keep ? undefined : onePiece(product),
    },
  };
}

/**
 * W-3265 swap: an exact code takes over from the product first picked by name. What that pick filled
 * is judged anew; what was typed since stays, and so does a tap on "n pieces" (W-3180). A row the pick
 * did not fill keeps its cost and pack.
 */
export function swapPrefill(
  product: Parameters<typeof linePrefillFor>[0],
  from: Parameters<typeof linePrefillFor>[0],
  row: FilledRow & {
    filled?: boolean;
    touched?: boolean;
    productId?: string;
    unitCost: string;
    packSize: string;
    casesWas?: { piece?: number };
  } & Pick<CaseRow, "lastCost">,
) {
  if (!row.filled) return linePrefillFor(product, row.touched ? row : { touched: true });
  const was = linePrefillFor(from, {});
  const fill = linePrefillFor(product, {});
  // A last price laid over the fill is not a typed cost.
  const unitCost = row.lastCost?.was ?? row.unitCost;
  // The tap's own conversion of a filled cost is not a typed cost.
  const converted = !row.costTyped && !!row.casesWas?.piece;
  const costTyped = unitCost !== was.unitCost && !converted;
  const n = packOf(row.packSize);
  const next = {
    ...fill,
    costTyped,
    ...(costTyped ? { unitCost } : {}),
    // A converted cost follows Pcs/case, so the new product's does too.
    ...(converted && fill.unitCost ? { casesWas: { packSize: n, piece: onePiece(product) } } : {}),
  };
  if (row.packTapped && row.packSize === "1")
    return next.packSize ? { ...next, ...toPieces(next, product), packSize: "1" } : next;
  if (row.packSize === was.packSize) return next;
  return {
    ...next,
    packSize: row.packSize,
    ...(!costTyped && next.unitCost ? { unitCost: costForPack(product, n) } : {}),
  };
}

/**
 * W-3053: lays what this supplier last charged for the line's product and case size over the fill. Only a line nobody
 * typed in and no order or saved bill priced; a bill with an order asks for no supplier. The same rows when nothing
 * changed.
 */
export function fillLastPrices<T extends CaseRow>(
  rows: T[],
  last: ReturnType<typeof useLastPrices>,
  products: ReadonlyArray<{ id: string } & Parameters<typeof caseCostPrefill>[0]>,
): T[] {
  const next = rows.map((row) => {
    // An order was linked or the supplier changed: that price goes at once, whatever else is on the line.
    const gone = row.lastCost && row.lastCost.by !== last.supplierId;
    const line = gone ? { ...row, unitCost: row.lastCost!.was, lastCost: undefined } : row;
    // What was laid, kept with a closed bill or sent with Create does not move by itself.
    if (line.lastCost || row.sentFor === last.supplierId + row.productId) return line;
    const prices = last.prices.get(row.productId);
    const product = products.find((p) => p.id === row.productId);
    if (!prices || !product) return line;
    if (row.touched || row.costTyped || row.orderCost || row.locked || row.unitLabel) return line;
    // A bill line that didn't say its pack counts as a piece only on a product not sold in cases.
    const unsaid = Number(product.unitsPerBox ?? 0) > 1 ? null : 1;
    const price = prices
      .filter((p) => (p.packSize ?? unsaid) === packOf(row.packSize))
      .sort((a, b) => b.billedOn.localeCompare(a.billedOn))[0];
    if (!price || isCaseCostSuspect(price.unitCost, Number(product.pricePerUnit ?? 0))) return line;
    const lastCost = { was: line.unitCost, on: price.billedOn, by: last.supplierId };
    return { ...line, unitCost: price.unitCost.toFixed(4), lastCost };
  });
  return next.some((row, i) => row !== rows[i]) ? next : rows;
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
const pieceCost = (p: Parameters<typeof caseCostPrefill>[0]) => {
  const n = onePiece(p);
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
  row: FilledRow & {
    touched?: boolean;
    unitLabel?: string;
    unit?: string;
    productId?: string;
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
  const patch = linePrefillFor(p, { ...row, touched: row.touched && !row.unitLabel });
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

/** Create was pressed: these lines go out as they are. Rows already marked come back untouched: that is no edit. */
export function markSent<T extends CaseRow>(rows: T[], supplierId: string): T[] {
  const sent = (r: T) => supplierId + r.productId;
  return rows.every((r) => r.sentFor === sent(r))
    ? rows
    : rows.map((r) => ({ ...r, sentFor: sent(r) }));
}
