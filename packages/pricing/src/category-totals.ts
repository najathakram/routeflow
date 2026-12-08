/**
 * B3: per-category section totals for a grouped invoice. Built ON `groupInvoiceLines` (one grouping rule: same keys, titles,
 * order and Other bucket), so a summary printed on an invoice always equals the sections that invoice prints.
 *
 * - Sums each line's STORED `subtotal` (post line discount, boxed-aware, pre tax, pre levy, pre invoice discount and shipping)
 *   in integer cents; it never re-derives `qty * unitPrice`. Tax and levy stay document-level.
 * - A null, undefined or non-finite subtotal counts as 0. Negative (credit) lines are summed signed.
 * - Never returns a section with zero lines. Returns `null` exactly when `groupInvoiceLines` does (grouping is not "category").
 *
 * CALLERS MUST RECONCILE: compare the sum of the returned section subtotals to the stored `Invoice.subtotal` (which
 * `sumInvoiceTotals` writes) and fall back to printing no section totals on a mismatch; legacy rows are not proven equal.
 */
import { fromCents, toCents } from "./cents";
import { groupInvoiceLines, type GroupableLine } from "./invoice-line-groups";
import type { MoneyLike } from "./invoice-totals";

export interface TotalableLine extends GroupableLine {
  /** Stored post-line-discount, boxed-aware line subtotal. Never re-derived from qty * unitPrice. */
  subtotal?: MoneyLike | null;
}

export interface CategoryTotal {
  /** Same key as the matching `InvoiceLineSection`. */
  key: string;
  /** Same title: first-seen trimmed spelling, or "Other items". */
  title: string;
  other: boolean;
  lineCount: number;
  /** Whole-cent dollars, signed. */
  subtotal: number;
}

/** Signed whole cents; `toCents` refuses negatives, so the sign is carried separately. */
function signedCents(value: MoneyLike | null | undefined): number {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? -toCents(-n) : toCents(n);
}

export function categoryTotals<T extends TotalableLine>(
  orderedLines: readonly T[],
  grouping: string | null | undefined,
): CategoryTotal[] | null {
  const sections = groupInvoiceLines(orderedLines, grouping);
  if (sections === null) return null;
  return sections
    .filter((section) => section.lines.length > 0)
    .map((section) => ({
      key: section.key,
      title: section.title,
      other: section.other,
      lineCount: section.lines.length,
      subtotal: fromCents(section.lines.reduce((sum, line) => sum + signedCents(line.subtotal), 0)),
    }));
}

export interface ReconciledCategoryTotals {
  totals: CategoryTotal[];
  /** True only when the signed section subtotals sum, in cents, to the stored invoice subtotal. */
  reconciled: boolean;
}

/**
 * The reconcile guard every renderer shares: `categoryTotals` plus the comparison to the stored `Invoice.subtotal`.
 * Print section totals only when `reconciled` (never for a missing, blank or negative stored subtotal); otherwise print none (headings stay). `null` = not grouped by category.
 */
export function reconcileCategoryTotals<T extends TotalableLine>(
  orderedLines: readonly T[],
  grouping: string | null | undefined,
  storedSubtotal: unknown,
): ReconciledCategoryTotals | null {
  const totals = categoryTotals(orderedLines, grouping);
  if (totals === null) return null;
  const stored = Number(storedSubtotal);
  const sumCents = totals.reduce((sum, t) => sum + signedCents(t.subtotal), 0);
  const missing = storedSubtotal == null || String(storedSubtotal).trim() === "";
  // A negative (credit-only) stored subtotal prints no section totals, same as a missing one.
  const reconciled =
    !missing && Number.isFinite(stored) && stored >= 0 && sumCents === signedCents(stored);
  return { totals, reconciled };
}
