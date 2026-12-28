import { fmtCalendarDay } from "@/lib/formatting";
import type { CaseRow } from "./CasePackHint";

type Row = Pick<CaseRow, "suspectCost" | "unitCost" | "lastCost" | "fillCost">;

/** True while a bill line's case cost was left blank by the 2x box-price rule and is still empty (W-2135). */
const hintOn = (row: Row) => !!row.suspectCost && row.unitCost === "";

const hintText = (row: Row) =>
  row.fillCost !== undefined
    ? `Last bill, ${fmtCalendarDay(row.lastCost?.on)}`
    : hintOn(row)
      ? "Type the cost per case from the bill."
      : "";

/** Spread on the case-cost input so a screen reader reads the hint, and any error, with the field. */
export const caseCostHintProps = (row: Row, i: number, errorId?: string) => {
  const ids = [errorId, hintText(row) && `vb-cost-hint-${i}`].filter(Boolean).join(" ");
  return {
    ...(errorId ? { "aria-invalid": true } : {}),
    ...(ids ? { "aria-describedby": ids } : {}),
  };
};

/** The one line under a case cost: the ask while it is empty, or the last bill's day. It wraps at 390 px. */
export function CaseCostHint({
  row,
  i,
  className = "",
}: {
  row: Row;
  i: number;
  className?: string;
}) {
  if (!hintText(row)) return null;
  return (
    <p id={`vb-cost-hint-${i}`} className={`mt-1 break-words text-xs text-navy/70 ${className}`}>
      {hintText(row)}
    </p>
  );
}
