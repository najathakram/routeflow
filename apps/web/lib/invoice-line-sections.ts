import { groupInvoiceLines, reconcileCategoryTotals } from "@routeflow/pricing";
import type { GroupableLine, TotalableLine } from "@routeflow/pricing";

/**
 * W-1485 R8 (SA-1308): the rows a page prints for a grouped invoice, built from `groupInvoiceLines` over the lines in their
 * stored order (no sorting here, none anywhere). `null` means the invoice is not grouped: the caller renders its existing
 * code path untouched. The regulated SEPARATE_SECTION heading is already folded into each line's snapshotted label at
 * stamp time, so a page must not section by tracked category on top of this (no line appears twice).
 */
export type InvoiceLineSectionRow<T> =
  | { kind: "heading"; label: string }
  | { kind: "item"; item: T }
  | { kind: "subtotal"; label: string; total: number };

export function invoiceLineSections<T extends GroupableLine & TotalableLine>(
  items: readonly T[],
  lineGrouping: string | null | undefined,
  /** W-1485 PR-3: pass the stored `Invoice.subtotal` to print section subtotals; they print only when they sum to it. */
  storedSubtotal?: unknown,
): InvoiceLineSectionRow<T>[] | null {
  const sections = groupInvoiceLines(items, lineGrouping);
  if (!sections) return null;
  const rec =
    storedSubtotal === undefined
      ? null
      : reconcileCategoryTotals(items, lineGrouping, storedSubtotal);
  const totalByKey = rec?.reconciled ? new Map(rec.totals.map((t) => [t.key, t.subtotal])) : null;
  const rows: InvoiceLineSectionRow<T>[] = [];
  for (const section of sections) {
    rows.push({ kind: "heading", label: section.title });
    for (const item of section.lines) rows.push({ kind: "item", item });
    const total = totalByKey?.get(section.key);
    if (total !== undefined) rows.push({ kind: "subtotal", label: section.title, total });
  }
  return rows;
}

/**
 * W-1367 PR-2: the "Summary by category" rows under a grouped invoice. Same reconcile guard as the section subtotals: null
 * (print nothing) unless grouped by category, the totals sum to the stored `Invoice.subtotal`, and there are two or more.
 */
export function invoiceCategorySummary<T extends GroupableLine & TotalableLine>(
  items: readonly T[],
  lineGrouping: string | null | undefined,
  storedSubtotal: unknown,
): { title: string; total: number }[] | null {
  const rec = reconcileCategoryTotals(items, lineGrouping, storedSubtotal);
  if (!rec?.reconciled || rec.totals.length < 2) return null;
  return rec.totals.map((t) => ({ title: t.title, total: t.subtotal }));
}
