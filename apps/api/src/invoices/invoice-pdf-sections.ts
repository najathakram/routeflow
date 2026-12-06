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
