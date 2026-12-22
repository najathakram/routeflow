import {
  productFamily,
  summarizeByFamily,
  type CountableLine,
  type FamilyRow,
} from "@routeflow/pricing";
import { safeParentName, type LooseLineProduct } from "./invoice-line-name";

/** A stored line as a paper reads it (W-2719). */
export type PaperLine = Omit<CountableLine, "product"> & {
  productId?: string | null;
  product?:
    (LooseLineProduct & { id?: string; unit?: string | null; unitsPerBox?: unknown }) | null;
};

/**
 * W-2719: "Total by product" for a paper (invoice PDF, packing slip, receipt): the screens' own count,
 * with the family's name passed through the same-business guard. A foreign parent's line counts as the
 * product itself; a parent that was never read leaves the whole list off.
 */
export function paperProductTotals(lines: ReadonlyArray<PaperLine>): FamilyRow[] {
  return summarizeByFamily(lines, ({ productId, product: p }) => {
    if (!productId && !p) return null;
    if (!p?.id || !p.name) return undefined;
    const name = safeParentName(p);
    return productFamily({
      id: p.id,
      name: p.name,
      parentProductId: p.parentProductId,
      parent: p.parent === undefined ? undefined : name ? { name } : null,
    });
  });
}

/** A part never breaks ("25 pcs"); a long list of units may wrap between parts (the screen's rule). */
export const wrapBetween = (text: string): string =>
  text
    .split(" · ")
    .map((part) => part.replace(/ /g, "\u00a0"))
    .join(" · ");
