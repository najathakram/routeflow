import { groupInvoiceLines } from "@routeflow/pricing";
import type { GroupableLine } from "@routeflow/pricing";

/**
 * W-1485 R8 (SA-1308): the rows a page prints for a grouped invoice, built from `groupInvoiceLines` over the lines in their
 * stored order (no sorting here, none anywhere). `null` means the invoice is not grouped: the caller renders its existing
 * code path untouched. The regulated SEPARATE_SECTION heading is already folded into each line's snapshotted label at
 * stamp time, so a page must not section by tracked category on top of this (no line appears twice).
 */
export type InvoiceLineSectionRow<T> =
  { kind: "heading"; label: string } | { kind: "item"; item: T };

export function invoiceLineSections<T extends GroupableLine>(
  items: readonly T[],
  lineGrouping: string | null | undefined,
): InvoiceLineSectionRow<T>[] | null {
  const sections = groupInvoiceLines(items, lineGrouping);
  if (!sections) return null;
  const rows: InvoiceLineSectionRow<T>[] = [];
  for (const section of sections) {
    rows.push({ kind: "heading", label: section.title });
    for (const item of section.lines) rows.push({ kind: "item", item });
  }
  return rows;
}
