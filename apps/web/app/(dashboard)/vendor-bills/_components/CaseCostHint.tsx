/** True while a bill line's case cost was left blank by the 2x box-price rule and is still empty (W-2135). */
const hintOn = (row: { suspectCost?: boolean; unitCost: string }) =>
  !!row.suspectCost && row.unitCost === "";

/** Spread on the case-cost input so a screen reader reads the hint with the field. */
export const caseCostHintProps = (row: { suspectCost?: boolean; unitCost: string }, i: number) =>
  hintOn(row) ? { "aria-describedby": `vb-cost-hint-${i}` } : {};

/** The one-line ask under an empty case-cost field; it wraps inside a narrow column at 390 px. */
export function CaseCostHint({
  row,
  i,
}: {
  row: { suspectCost?: boolean; unitCost: string };
  i: number;
}) {
  if (!hintOn(row)) return null;
  return (
    <p id={`vb-cost-hint-${i}`} className="mt-1 break-words text-xs text-navy/70">
      Type the cost per case from the bill.
    </p>
  );
}
