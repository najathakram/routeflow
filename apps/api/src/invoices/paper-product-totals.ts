import {
  summarizeByProduct,
  type CountableLine,
  type FamilyRow,
  type ProductLine,
} from "@routeflow/pricing";
import { lineProductName, safeParentName, type LooseLineProduct } from "./invoice-line-name";

/** A stored line as a paper reads it (W-2719). */
export type PaperLine = Omit<CountableLine, "product"> & {
  productId?: string | null;
  product?:
    (LooseLineProduct & { id?: string; unit?: string | null; unitsPerBox?: unknown }) | null;
};

/** The product a stored line counts under, through the same-business guard. Null = none, undefined = not read. */
export function paperLineProduct({ productId, product: p }: PaperLine) {
  if (!productId && !p) return null;
  if (!p?.id || !p.name) return undefined;
  const name = safeParentName(p);
  return {
    id: p.id,
    name: p.name,
    fullName: lineProductName({ ...p, name: p.name, nameIsWhole: p.nameIsWhole ?? false }),
    parentProductId: p.parentProductId,
    parent: p.parent === undefined ? undefined : name ? { name } : null,
  };
}

/**
 * W-2719: "Total by product" for a paper (invoice PDF, packing slip, receipt): the screens' own count,
 * with the family's name passed through the same-business guard. A foreign parent's line counts as the
 * product itself; a parent that was never read leaves the whole list off, and so does a row with no
 * total: a customer should not have to work out "7 lines".
 */
export function paperProductTotals(
  lines: ReadonlyArray<PaperLine>,
  picked: ReadonlyArray<ProductLine> = [],
): FamilyRow[] {
  const rows = summarizeByProduct(lines, paperLineProduct, picked);
  return rows.some((r) => r.unclear) ? [] : rows;
}
