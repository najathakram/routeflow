import { fmtCalendarDay } from "@/lib/formatting";

/** `lastOn`: the day of the supplier's last bill, while its price stands in the line (W-3053). */
type Row = { suspectCost?: boolean; unitCost: string; lastOn?: string };

/** True while a bill line's case cost was left blank by the 2x box-price rule and is still empty (W-2135). */
const hintOn = (row: Row) => !!row.suspectCost && row.unitCost === "";

const hintText = (row: Row) =>
  row.lastOn
    ? `Last billed ${fmtCalendarDay(row.lastOn)}`
    : hintOn(row) && "Type the cost per case from the bill.";

/** Spread on the case-cost input so a screen reader reads the hint, and any error, with the field. */
export const caseCostHintProps = (row: Row, i: number, wrong?: boolean) => {
  const hint = hintText(row) && `vb-cost-hint-${i}`;
  const ids = [wrong && `vb-cost-err-${i}`, hint].filter(Boolean).join(" ");
  return {
    ...(wrong ? { "aria-invalid": true } : {}),
    ...(ids ? { "aria-describedby": ids } : {}),
  };
};

/** The one line under a case cost: the last bill's day, or the ask while it is empty. It wraps at 390 px. */
export function CaseCostHint({
  row,
  i,
  className = "",
}: {
  row: Row;
  i: number;
  className?: string;
}) {
  const text = hintText(row);
  if (!text) return null;
  return (
    <p id={`vb-cost-hint-${i}`} className={`mt-1 break-words text-xs text-navy/70 ${className}`}>
      {text}
    </p>
  );
}
