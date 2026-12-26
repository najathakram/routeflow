/** What stops a new supplier bill from being sent, by field. */
export function billProblems(
  supplierId: string,
  billDate: string,
  dueDate: string,
  lineItems: Array<{ description: string; qty: string; unitCost: string }>,
) {
  const errs: Record<string, string> = {};
  if (!supplierId) errs.supplierId = "Select a supplier.";
  if (!billDate) errs.billDate = "Bill date is required.";
  if (!dueDate) errs.dueDate = "Due date is required.";
  if (lineItems.length === 0) errs.items = "Add at least one line item.";
  lineItems.forEach((row, i) => {
    if (!row.description.trim()) errs[`desc_${i}`] = "Description is required.";
    if (!row.qty || parseFloat(row.qty) <= 0) errs[`qty_${i}`] = "Quantity must be greater than 0.";
    // B469: cost may be NEGATIVE (a discount/deposit line, mirroring mobile
    // scan-to-bill since #791) — only require that a number was entered.
    // The server enforces the real invariant (the bill must not NET
    // negative) via MONEY_INVARIANT on save.
    if (row.unitCost === "" || Number.isNaN(parseFloat(row.unitCost))) {
      errs[`cost_${i}`] = "Cost is required.";
    }
  });
  return errs;
}

/** The messages of the last refused press that are still true: a corrected field loses its words. */
export const stillWrong = (flagged: Record<string, string>, problems: Record<string, string>) =>
  Object.fromEntries(Object.entries(problems).filter(([key]) => key in flagged));

/** Line messages are keyed by line number: removing line `i` drops its own and moves the later ones up. */
export function dropLine(flagged: Record<string, string>, i: number) {
  const next: Record<string, string> = {};
  for (const [key, words] of Object.entries(flagged)) {
    const m = /^(desc|qty|cost)_(\d+)$/.exec(key);
    const n = m ? Number(m[2]) : -1;
    if (n === i) continue;
    next[n > i ? `${m![1]}_${n - 1}` : key] = words;
  }
  return next;
}

/** Quantity and cost words, full width under the line (the columns are too narrow at 390 px). */
export function LineErrors({ errors, i }: { errors: Record<string, string>; i: number }) {
  return (["qty", "cost"] as const).map(
    (k) =>
      errors[`${k}_${i}`] && (
        <p key={k} id={`vb-${k}-err-${i}`} className="text-xs text-danger">
          {errors[`${k}_${i}`]}
        </p>
      ),
  );
}
