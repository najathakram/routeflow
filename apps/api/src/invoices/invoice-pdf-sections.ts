/**
 * W-1485: the sections the invoice PDF prints for a grouped invoice: `groupInvoiceLines` grouping, `categoryTotals` figures
 * (pre tax and levy). GUARD: if the totals do not sum (in cents) to the stored subtotal, headings stay and totals are null.
 */
import {
  groupInvoiceLines,
  reconcileCategoryTotals,
  type GroupableLine,
  type TotalableLine,
} from "@routeflow/pricing";

/** `null` when not grouped. */
export function planPdfSections<T extends GroupableLine & TotalableLine>(
  items: readonly T[],
  lineGrouping: string | null | undefined,
  storedSubtotal: unknown,
): {
  sections: { key: string; title: string; lines: T[]; total: number | null }[];
  totalsPrinted: boolean;
} | null {
  const sections = groupInvoiceLines(items, lineGrouping);
  const rec = reconcileCategoryTotals(items, lineGrouping, storedSubtotal);
  if (!sections || !rec) return null;
  const totalsPrinted = rec.reconciled;
  const byKey = new Map(rec.totals.map((t) => [t.key, t.subtotal]));
  return {
    totalsPrinted,
    sections: sections.map((s) => ({
      key: s.key,
      title: s.title,
      lines: s.lines,
      total: totalsPrinted ? (byKey.get(s.key) ?? null) : null,
    })),
  };
}

/**
 * W-1367 PR-2: the "Summary by category" rows for the PDF and the email: one per section, in section order, with the
 * section totals `planPdfSections` already reconciled. Null (print nothing) unless the tenant turned `showCategorySummary` on
 * (the live layout setting, off by default), the totals reconciled, the invoice is grouped and there are two or more categories.
 * Independent of `hideSectionSubtotals`.
 */
export function categorySummaryRows(
  plan: ReturnType<typeof planPdfSections>,
  showCategorySummary = false,
): { title: string; total: number }[] | null {
  if (!plan || !showCategorySummary || !plan.totalsPrinted) return null;
  const rows = plan.sections.flatMap((s) =>
    s.total == null ? [] : [{ title: s.title, total: s.total }],
  );
  return rows.length >= 2 ? rows : null;
}
