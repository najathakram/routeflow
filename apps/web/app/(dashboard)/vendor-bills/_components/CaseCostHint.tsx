import { billLineUnit, round4 } from "@routeflow/pricing";
import { pieceMoney } from "@/lib/cost-entry";

interface CostRow {
  suspectCost?: boolean;
  unitCost: string;
  packSize?: number | string;
  unitLabel?: string | null;
  locked?: boolean;
  /** Price and case size as saved, on a line of a saved bill. */
  was?: { unitCost: string; packSize: string };
}

/**
 * The ask while the 2x box-price rule left the case cost blank (W-2135). Else what a changed price or case size comes to in
 * the other unit (W-3458). `box`: the product's pieces per box.
 */
const hintFor = (row: CostRow, box?: number | null) => {
  if (row.suspectCost && row.unitCost === "") return "Type the cost per case from the bill.";
  const { was, unitLabel, locked } = row;
  const cost = Number(row.unitCost);
  const { stated, factor } = billLineUnit({ packSize: Number(row.packSize), unitLabel });
  if (!was || locked || stated || !(cost > 0)) return null;
  if (cost === Number(was.unitCost) && row.packSize === was.packSize) return null;
  if (factor > 1) return `That's ${pieceMoney(round4(cost / factor))} a piece.`;
  return box && box > 1 ? `That's ${pieceMoney(round4(cost * box))} a case of ${box}.` : null;
};

/** Spread on the case-cost input so a screen reader reads the hint, and any error, with the field. */
export const caseCostHintProps = (
  row: CostRow,
  i: number,
  errorId?: string,
  box?: number | null,
) => {
  const ids = [errorId, hintFor(row, box) && `vb-cost-hint-${i}`].filter(Boolean).join(" ");
  return {
    ...(errorId ? { "aria-invalid": true } : {}),
    ...(ids ? { "aria-describedby": ids } : {}),
  };
};

/** The one line under the cost field; it wraps inside a narrow column at 390 px. */
export function CaseCostHint({ row, i, box }: { row: CostRow; i: number; box?: number | null }) {
  const hint = hintFor(row, box);
  if (!hint) return null;
  return (
    <p id={`vb-cost-hint-${i}`} className="mt-1 break-words text-xs text-navy/70">
      {hint}
    </p>
  );
}
