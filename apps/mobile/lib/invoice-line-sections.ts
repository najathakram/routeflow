import { groupInvoiceLines, type GroupableLine } from "@routeflow/pricing";

/**
 * W-1485 R7/R8 (SA-1308): the flat row list an invoice screen prints when the invoice was frozen with
 * `lineGrouping: "category"`. Mirrors web's `lib/invoice-line-sections.ts` (same contract). Presentation only.
 *
 * Grouping, label matching, the "Other items" bucket and the NSF-fee-last rule all live in
 * `groupInvoiceLines` (@routeflow/pricing); this only flattens its sections into heading + item rows. It never sorts
 * and never mutates the input. Returns `null` when the invoice is not grouped (every old invoice): the caller then
 * renders its existing flat list, same code path as before.
 */
export type InvoiceLineRow<T> = { kind: "heading"; label: string } | { kind: "item"; item: T };

export function invoiceLineSections<T extends GroupableLine>(
  orderedLines: readonly T[],
  grouping: string | null | undefined,
): InvoiceLineRow<T>[] | null {
  const sections = groupInvoiceLines(orderedLines, grouping);
  if (sections === null) return null;
  const rows: InvoiceLineRow<T>[] = [];
  for (const section of sections) {
    rows.push({ kind: "heading", label: section.title });
    for (const item of section.lines) rows.push({ kind: "item", item });
  }
  return rows;
}

/**
 * What a screen maps over: the grouped rows when the invoice is grouped, else every line as a plain item row in the
 * stored order (so an ungrouped invoice prints exactly the flat list it always did).
 */
export function invoiceDisplayRows<T extends GroupableLine>(
  orderedLines: readonly T[],
  grouping: string | null | undefined,
): InvoiceLineRow<T>[] {
  return (
    invoiceLineSections(orderedLines, grouping) ??
    orderedLines.map((item): InvoiceLineRow<T> => ({ kind: "item", item }))
  );
}
