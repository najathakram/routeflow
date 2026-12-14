import { billLineUnit } from "@routeflow/pricing";

/**
 * A picked product's case size and case cost for a bill line. `averageCost` is per PIECE and a boxed
 * product's bill line is priced per CASE, so the case cost is average x pieces per box (receive() divides
 * it back by the pack). Null when the product has no case size: the caller keeps the line as it is.
 */
export function caseCostPrefill(p: {
  averageCost?: string | number | null;
  standardCost?: string | number | null;
  unitsPerBox?: number | null;
}): { packSize: number; unitCost: string } | null {
  const upb = Math.trunc(Number(p.unitsPerBox ?? 0));
  if (!(upb > 1)) return null;
  const perPiece = Number(p.averageCost ?? p.standardCost ?? 0);
  return { packSize: upb, unitCost: perPiece > 0 ? (perPiece * upb).toFixed(4) : "" };
}

/** The edit-row fields a product pick reads and writes. */
interface PrefillRow {
  unitCost: string;
  packSize: string;
  unitLabel?: string | null;
}

/**
 * Prefill for a product picked on a saved bill's line: COST-side truth, never the selling price. A product
 * with no case size leaves the row's own pack and case cost alone (clearing them would re-denominate an
 * already-boxed line into pieces). A cost the user already typed is kept: only an empty field is prefilled
 * (W-2135 S3: re-picking a product overwrote 41.25 with 206.25 from a per-box average).
 */
export function linePrefillFor(
  p: { id: string; name: string } & Parameters<typeof caseCostPrefill>[0],
  row: PrefillRow,
): { productId: string; description: string; packSize?: string; unitCost?: string } {
  const patch: ReturnType<typeof linePrefillFor> = { productId: p.id, description: p.name };
  const boxed = caseCostPrefill(p);
  const empty = row.unitCost.trim() === "";
  if (boxed) {
    patch.packSize = String(boxed.packSize);
    if (empty && boxed.unitCost) patch.unitCost = boxed.unitCost;
  } else if (
    empty &&
    !billLineUnit({ packSize: parseInt(row.packSize, 10), unitLabel: row.unitLabel }).boxed
  ) {
    // No catalog case size: only prefill when the row itself is priced per piece.
    const perPiece = Number(p.averageCost ?? p.standardCost ?? 0);
    if (perPiece > 0) patch.unitCost = perPiece.toFixed(4);
  }
  return patch;
}
