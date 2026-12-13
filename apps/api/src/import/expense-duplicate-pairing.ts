/**
 * W-2015: which rows of an expenses file are repeats of expenses already on file.
 * Pure, so the outcome can be pinned in every row order. One call per group of rows that share
 * day, amount, category and vendor; `history` holds the references of the matching live expenses.
 */
export const normalizeExpenseRef = (ref: string | null | undefined): string =>
  (ref ?? "").trim().toLowerCase();

/** Returns, per file row, whether it is a duplicate (skip) or a separate expense (keep). */
export function pairExpenseDuplicates(fileRefs: string[], historyRefs: string[]): boolean[] {
  const file = fileRefs.map(normalizeExpenseRef);
  const hist = historyRefs.map(normalizeExpenseRef);
  const skip = file.map(() => false);
  const used = hist.map(() => false);

  // One document per reference: an export may repeat the document total on every line.
  const seen = new Set<string>();
  file.forEach((r, i) => {
    if (!r) return;
    if (seen.has(r)) skip[i] = true;
    seen.add(r);
  });

  // Pass 1 settles equal references (both blank counts as equal); pass 2 pairs what is left
  // where exactly one side is blank. Row order cannot change which expenses are kept.
  const pair = (fits: (f: string, h: string) => boolean) => {
    file.forEach((f, i) => {
      if (skip[i]) return;
      const j = hist.findIndex((h, k) => !used[k] && fits(f, h));
      if (j !== -1) {
        used[j] = true;
        skip[i] = true;
      }
    });
  };
  pair((f, h) => f === h);
  pair((f, h) => !f !== !h);
  return skip;
}

/** One valid row of an expenses file, ready to write. `key` groups rows that can duplicate each other. */
export type PlannedExpense = {
  /** 1-based data row in the file, kept so a write error names the right row after skips. */
  rowNumber: number;
  key: string;
  categoryId: string;
  amount: number;
  date: Date;
  dayStart: Date;
  referenceNumber: string | null;
  description: string | null;
  notes: string | null;
  supplierId: string | null;
};
