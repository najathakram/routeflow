/**
 * W-1485 PR-2c: category sections in the invoice email and the payment reminder (one renderer). Same rules as the invoice
 * PDF: `planPdfSections` does the grouping and the reconcile guard, so a section total prints only when the sections sum
 * (in cents) to the stored subtotal. Headings always print for a grouped invoice. A null, blank or negative stored subtotal
 * prints no section totals; `hideSubtotals` (the tenant's hideSectionSubtotals, as on the PDF) keeps headings and lines only. Presentation only: no money is computed here, and no markup (email.service.ts renders the parts).
 */
import { categorySummaryRows, planPdfSections } from "../invoices/invoice-pdf-sections";

type SectionLine = {
  subtotal: number;
  productCategoryLabel?: string | null;
  systemKind?: string | null;
};

export type EmailSectionPart<T> =
  | { kind: "heading"; title: string }
  | { kind: "line"; item: T }
  | { kind: "subtotal"; title: string; total: number };

/** The rows to print, in order. An ungrouped invoice is just its lines (rendered exactly as before). */
export function emailSectionParts<T extends SectionLine>(
  items: readonly T[],
  sectionGrouping: string | null | undefined,
  storedSubtotal: number | null | undefined,
  hideSubtotals = false,
): EmailSectionPart<T>[] {
  // null or negative stored subtotal: no totals (the #5169 rule; the PDF follows once #5169 lands): NaN makes `planPdfSections` print headings only
  const stored = storedSubtotal == null || !(storedSubtotal >= 0) ? Number.NaN : storedSubtotal;
  const plan = planPdfSections(items, sectionGrouping, stored);
  if (!plan) return items.map((item) => ({ kind: "line", item }));
  return plan.sections.flatMap((s) => [
    { kind: "heading" as const, title: s.title },
    ...s.lines.map((item) => ({ kind: "line" as const, item })),
    ...(s.total != null && !hideSubtotals
      ? [{ kind: "subtotal" as const, title: s.title, total: s.total }]
      : []),
  ]);
}

/** W-1367 PR-2: the "Summary by category" rows under the lines (same guard as `emailSectionParts`; null prints nothing). */
export function emailCategorySummary(
  items: readonly SectionLine[],
  sectionGrouping: string | null | undefined,
  storedSubtotal: number | null | undefined,
  hideSubtotals = false,
): { title: string; total: number }[] | null {
  const stored = storedSubtotal == null || !(storedSubtotal >= 0) ? Number.NaN : storedSubtotal;
  return categorySummaryRows(planPdfSections(items, sectionGrouping, stored), hideSubtotals);
}
