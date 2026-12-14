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
 * Prefill for a product picked on a bill line: COST-side truth, never the selling price. A cost the user
 * already typed is never re-read in another unit: then only the product changes and the row keeps its own
 * Pcs/case and cost. An empty cost is filled together with the case size (W-2135 S3: a re-pick used to
 * replace 41.25 with 206.25). A product with no case size leaves a boxed row alone.
 */
export function linePrefillFor(
  p: { id: string; name: string } & Parameters<typeof caseCostPrefill>[0],
  row: PrefillRow,
): { productId: string; description: string; packSize?: string; unitCost?: string } {
  const patch: ReturnType<typeof linePrefillFor> = { productId: p.id, description: p.name };
  if (row.unitCost.trim() !== "") return patch;
  const boxed = caseCostPrefill(p);
  if (boxed) {
    patch.packSize = String(boxed.packSize);
    if (boxed.unitCost) patch.unitCost = boxed.unitCost;
  } else if (
    !billLineUnit({ packSize: parseInt(row.packSize, 10), unitLabel: row.unitLabel }).boxed
  ) {
    const perPiece = Number(p.averageCost ?? p.standardCost ?? 0);
    if (perPiece > 0) patch.unitCost = perPiece.toFixed(4);
  }
  return patch;
}

/**
 * The New-bill line update for a picked or just-created product, through `linePrefillFor`. A line that
 * states its own unit (a PO lot) starts over: its label, pack and cost belonged to the old product.
 */
export function pickLineUpdate(
  p: { id: string; name: string; unit: string } & Parameters<typeof caseCostPrefill>[0],
  row: { unitCost: string; packSize?: number; unitLabel?: string },
): { productId: string; description: string; unit: string; unitCost?: string; packSize?: number } {
  const own = row.unitLabel
    ? { unitCost: "", packSize: "" }
    : { unitCost: row.unitCost, packSize: String(row.packSize ?? "") };
  const { packSize, ...rest } = linePrefillFor(p, own);
  return { ...rest, unit: p.unit, ...(packSize ? { packSize: Number(packSize) } : {}) };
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
  const piece = p.averageCost ? parseFloat(String(p.averageCost)).toFixed(4) : "";
  const fresh = {
    unit: p.unit,
    qty: "1",
    unitCost: boxed?.unitCost ?? piece,
    ...(boxed ? { packSize: boxed.packSize } : {}),
  };
  return { existing, fresh };
}
