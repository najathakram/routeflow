import { fmtCalendarDay } from "@/lib/formatting";
import type { CaseRow } from "./CasePackHint";

type Row = Pick<CaseRow, "suspectCost" | "unitCost"> & Partial<CaseRow>;

/** Where a cost nobody typed comes from (W-3053). */
const costSource = (row: Row) => {
  if (!row.productId || row.unitCost === "" || row.unitLabel) return "";
  if (row.touched || row.costTyped || row.orderCost || row.locked) return "";
  return row.lastCost ? `Last bill, ${fmtCalendarDay(row.lastCost.on)}` : "Product cost";
};

/** True while a bill line's case cost was left blank by the 2x box-price rule and is still empty (W-2135). */
const hintOn = (row: Row) => !!row.suspectCost && row.unitCost === "";

/** Spread on the case-cost input so a screen reader reads the hint, and any error, with the field. */
export const caseCostHintProps = (row: Row, i: number, errorId?: string) => {
  const ids = [errorId, (hintOn(row) || costSource(row)) && `vb-cost-hint-${i}`]
    .filter(Boolean)
    .join(" ");
  return {
    ...(errorId ? { "aria-invalid": true } : {}),
    ...(ids ? { "aria-describedby": ids } : {}),
  };
};

/** Under the case-cost field: the ask while it is empty, else its source. It wraps in a narrow column at 390 px. */
export function CaseCostHint({
  row,
  i,
  className = "",
}: {
  row: Row;
  i: number;
  className?: string;
}) {
  const text = hintOn(row) ? "Type the cost per case from the bill." : costSource(row);
  if (!text) return null;
  return (
    <p id={`vb-cost-hint-${i}`} className={`mt-1 break-words text-xs text-navy/70 ${className}`}>
      {text}
    </p>
  );
}
