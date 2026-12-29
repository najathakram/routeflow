import {
  billLineUnit,
  costPerSellingUnit,
  isCaseCostSuspect,
  roundMoney,
} from "@routeflow/pricing";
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

/** The stored cost is above the selling price: the line asks to check it, or for the cost where it stayed blank. */
const aboveSale = (p: Parameters<typeof caseCostPrefill>[0]) =>
  Number(p.pricePerUnit ?? 0) > 0 &&
  roundMoney(costPerSellingUnit(onePiece(p), p.unitsPerBox)) > Number(p.pricePerUnit);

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
    suspectCost: aboveSale(p),
  };
}

/** The unrounded cost of one piece. */
const onePiece = (p: Parameters<typeof caseCostPrefill>[0]) =>
  Number(p.averageCost ?? p.standardCost ?? 0);

/** The "n pieces" tap on a case line (W-3180). A typed cost, an order's or a blank one never changes. */
export function toPieces(
  row: {
    unitCost?: string;
    packSize?: number | string;
    costTyped?: boolean;
    orderCost?: boolean;
    packTapped?: boolean;
    suspectCost?: boolean;
  },
  product: Parameters<typeof caseCostPrefill>[0],
) {
  const unitCost = row.unitCost ?? "";
  // An average that is really a case cost (the 2x rule) is no piece cost to multiply back.
  const keep = row.costTyped || row.orderCost || unitCost === "" || suspectBlank(product);
  return {
    packSize: 1,
    packTapped: true,
    unitCost: keep ? unitCost : pieceCost(product),
    suspectCost: !keep && aboveSale(product),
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
  row: {
    filled?: boolean;
    unitCost: string;
    packSize: string;
    costTyped?: boolean;
    packTapped?: boolean;
    casesWas?: { piece?: number };
  },
) {
  const was = row.filled ? linePrefillFor(from, {}) : undefined;
  const fill = linePrefillFor(product, { touched: !was });
  if (!was) return fill;
  // The tap's own conversion of a filled cost is not a typed cost.
  const converted = !row.costTyped && !!row.casesWas?.piece;
  const costTyped = row.unitCost !== was.unitCost && !converted;
  const n = Math.max(Math.trunc(Number(row.packSize) || 0), 1);
  const next = {
    ...fill,
    costTyped,
    ...(costTyped ? { unitCost: row.unitCost } : {}),
    // A converted cost follows Pcs/case, so the new product's does too.
    ...(converted && fill.unitCost ? { casesWas: { packSize: n, piece: onePiece(product) } } : {}),
  };
  if (row.packTapped && row.packSize === "1")
    return next.packSize ? { ...next, ...toPieces(next, product), packSize: "1" } : next;
  if (row.packSize === was.packSize) return next;
  return {
    ...next,
    packSize: row.packSize,
    ...(converted && next.unitCost
      ? { unitCost: costPerSellingUnit(onePiece(product), n).toFixed(4) }
      : {}),
  };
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
  rows: Array<{
    productId: string;
    packSize?: number | string;
    unitLabel?: string | null;
    locked?: boolean;
  }>,
) {
  const levels = (p as { scanMatch?: { levels?: string[] } }).scanMatch?.levels ?? [];
  const boxed = levels.includes("UNIT") && !levels.includes("BOX") ? null : caseCostPrefill(p);
  const pack = boxed?.packSize ?? 1;
  const existing = rows.findIndex(
    (r) =>
      r.productId === p.id &&
      !r.unitLabel &&
      !r.locked &&
      Math.max(1, Number(r.packSize) || 1) === pack,
  );

  const scanned = boxed ? undefined : boxShare(p);
  const fresh = {
    unit: p.unit,
    qty: "1",
    unitCost: boxed?.unitCost ?? pieceCost(p),
    ...(boxed ? { packSize: boxed.packSize } : {}),
    ...(scanned ? { scanned } : {}),
    ...(aboveSale(p) ? { suspectCost: true } : {}),
  };
  return { existing, fresh };
}

/** One piece's share of a stored cost that is plainly a box's (W-3581); or a saved line's cost, for its Pcs/case. */
export type ScannedPiece = { piece: number; stored: number } | { saved: number; pack: number };

type Costed = Parameters<typeof caseCostPrefill>[0];
const boxShare = (p: Costed) =>
  suspectBlank(p)
    ? { piece: onePiece(p) / Math.trunc(Number(p.unitsPerBox)), stored: onePiece(p) }
    : undefined;

/**
 * The lines as shown and sent: a scanned piece of such a product costs its share of the box, for its Pcs/case. A saved
 * line at that share, or below it on an order's bill, follows a changed Pcs/case (`products`: its product). With an
 * order linked it is the order's cost where that is lower; where the page can't tell, a scanned one is never above the
 * stored cost. A bill the share would take below zero, or that lost a charge's line (`keep`), keeps the stored cost.
 */
export function scannedCosts<
  Row extends {
    productId: string;
    qty: string;
    unitCost: string;
    packSize?: number | string;
    scanned?: ScannedPiece;
  },
>(
  rows: Row[],
  order: ReadonlyArray<{ productId: string; unitCost?: number | string }> | null | undefined,
  products: ReadonlyArray<{ id: string } & Costed> = [],
  keep = false,
): Row[] {
  const twice = new Set(order?.map((o) => o.productId)).size !== order?.length;
  const agreed = (id: string) =>
    (!twice && Number(order?.find((o) => o.productId === id)?.unitCost)) || 0;
  const marks = rows.map(({ scanned: s, productId }) => {
    if (!s || "stored" in s) return s && { ...s, saved: 0, pack: 0 };
    const p = products.find((x) => x.id === productId);
    const box = p && boxShare(p);
    if (!box || !(s.saved > 0)) return undefined;
    const at = (piece: number) =>
      costPerSellingUnit(piece, s.pack).toFixed(4) === s.saved.toFixed(4);
    const share = at(box.piece) || at(Math.min(box.piece, agreed(productId)));
    if (share && s.pack !== Math.trunc(Number(p.unitsPerBox))) return { ...box, ...s };
    // The order took this cost a piece.
    const own = s.saved / s.pack;
    const ordered = order === null || (order && s.pack === 1);
    return ordered && own <= box.piece ? { ...box, ...s, piece: own } : undefined;
  });
  if (!marks.some(Boolean)) return rows;
  const costs = rows.map((r, i) => {
    const s = marks[i];
    if (!s) return parseFloat(r.unitCost) || 0;
    const limit = agreed(r.productId);
    const n = Math.max(Math.trunc(Number(r.packSize) || 0), 1);
    if (n === s.pack) return s.saved;
    const cost = costPerSellingUnit(limit ? Math.min(s.piece, limit) : s.piece, n);
    const sure = order === undefined || limit || (order === null && s.pack);
    return sure ? cost : Math.min(cost, s.stored);
  });
  const total = rows.reduce((sum, r, i) => sum + (parseFloat(r.qty) || 0) * costs[i], 0);
  return rows.map((r, i) => {
    const s = marks[i];
    if (!s) return r;
    const cost = keep || roundMoney(total) < 0 ? Math.max(s.saved, s.stored) : costs[i];
    return { ...r, scanned: s, unitCost: cost.toFixed(4), suspectCost: true };
  });
}

type Amount = { productId?: string | null; qty: number | string; unitCost: number | string };
/** What the lines without a product add up to. */
const unlinked = (lines: ReadonlyArray<Amount>) =>
  roundMoney(
    lines.reduce((sum, l) => sum + (l.productId ? 0 : Number(l.qty) * Number(l.unitCost)), 0),
  );
/** The lines without a product add up to less than when saved: a freight charge may need the bill's amount. */
export const chargeLineCut = (
  saved: ReadonlyArray<Amount> = [],
  rows: ReadonlyArray<Amount & { description: string }>,
) => unlinked(saved) > Math.max(0, unlinked(rows.filter((r) => r.description.trim())));
