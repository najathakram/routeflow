type HintRow = {
  suspectCost?: boolean;
  unitCost: string;
  costTyped?: boolean;
  packSize?: number | string;
};

/** What a bill line says while the product's saved cost is above its selling price (W-2135, W-3581). */
const hintOf = (row: HintRow) => {
  if (!row.suspectCost) return "";
  if (row.unitCost === "")
    return Number(row.packSize) > 1 ? "Type the cost per case from the bill." : "";
  return row.costTyped ? "" : "Check the bill: the product's saved cost looks too high.";
};

/** Spread on the case-cost input so a screen reader reads the hint, and any error, with the field. */
export const caseCostHintProps = (row: HintRow, i: number, errorId?: string) => {
  const ids = [errorId, hintOf(row) && `vb-cost-hint-${i}`].filter(Boolean).join(" ");
  return {
    ...(errorId ? { "aria-invalid": true } : {}),
    ...(ids ? { "aria-describedby": ids } : {}),
  };
};

/** The one-line ask under the cost field; it wraps inside a narrow column at 390 px. */
export function CaseCostHint({ row, i }: { row: HintRow; i: number }) {
  const hint = hintOf(row);
  if (!hint) return null;
  return (
    <p id={`vb-cost-hint-${i}`} className="mt-1 break-words text-xs text-navy/70">
      {hint}
    </p>
  );
}
