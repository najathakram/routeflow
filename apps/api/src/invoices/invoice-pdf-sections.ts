/**
 * W-1485: the sections the invoice PDF prints for a grouped invoice: `groupInvoiceLines` grouping, `categoryTotals` figures
 * (pre tax and levy). GUARD: if the totals do not sum (in cents) to the stored subtotal, headings stay and totals are null.
 */
import {
  categoryTotals,
  groupInvoiceLines,
  toCents,
  type GroupableLine,
  type TotalableLine,
} from "@routeflow/pricing";

const signedCents = (n: number): number => (n < 0 ? -toCents(-n) : toCents(n));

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
  const totals = categoryTotals(items, lineGrouping);
  if (!sections || !totals) return null;
  const stored = Number(storedSubtotal);
  const sumCents = totals.reduce((sum, t) => sum + signedCents(t.subtotal), 0);
  const totalsPrinted = Number.isFinite(stored) && sumCents === signedCents(stored);
  const byKey = new Map(totals.map((t) => [t.key, t.subtotal]));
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
