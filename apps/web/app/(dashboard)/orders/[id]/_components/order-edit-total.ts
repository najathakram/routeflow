import {
  needsLiveCategory,
  recomputeCategoryTax,
  regulatedUnitBasis,
  storedUnitSplit,
  sumInvoiceTotals,
  type DiscountTaxBase,
  type RecomputeCategoryTaxLine,
} from "@routeflow/pricing";
import type { OrderItem } from "@/lib/api/orders";
import type { TrackedCategory } from "@/lib/api/tracked-categories";
import { lineOwnPack } from "@/lib/line-own-pack";
import {
  buildItemUpdates,
  editLineFreeUnits,
  editLineSubtotal,
  type EditItemState,
} from "./order-line-edit";

/** `GET /orders/:id` sends each line's stored category rate too. */
type StoredLine = OrderItem &
  Pick<
    RecomputeCategoryTaxLine,
    "categoryTaxType" | "categoryTaxRate" | "categoryPriceIncludesTax"
  >;
type LineProduct = { id: string; trackedCategoryId?: string | null };

/** The stored line behind a form line; none for an added line or another product in its place. */
export const storedOf = (it: EditItemState, stored: readonly StoredLine[]) =>
  it.isNew || it.substituteProductId ? undefined : stored.find((r) => r.id === it.id);

/** Whose category and rate a line is taxed at; undefined while its product is unread. */
export const rateSource = (
  it: EditItemState,
  stored: readonly StoredLine[],
  products: readonly LineProduct[],
): Partial<StoredLine> | undefined => {
  const row = storedOf(it, stored);
  if (row || !it.productId) return row ?? {};
  const product = products.find((p) => p.id === it.productId);
  return product && { trackedCategoryId: product.trackedCategoryId };
};

/** The line's money after the save: as stored when Save sends neither its quantity nor its price. */
function savedSubtotal(it: EditItemState, row: StoredLine | undefined): number {
  if (row?.subtotal == null || it.countLocked) return editLineSubtotal(it);
  const [sent] = buildItemUpdates([it], [row]);
  return sent?.qty === undefined && sent?.unitPrice === undefined
    ? Number(row.subtotal)
    : editLineSubtotal(it);
}

/** The pieces a tax per piece counts, as the server reads the saved line (`linePieceQty`). */
function linePieces(it: EditItemState, row: StoredLine | undefined): number {
  const held = row && (it.countLocked ? row : storedUnitSplit(it, it.storedLine));
  if (held) return Number(held.qty);
  if (it.unitLabel) {
    const own = row && it.unitLabel === it.originalUnitLabel;
    return it.qty * (Number(own ? it.heldUnitsPerBox : it.unitsPerBox) || 1);
  }
  // a line sold before its product had a pack keeps its count as pieces
  const inPieces = it.boxSplit || (row && lineOwnPack(row).kind === "none");
  return regulatedUnitBasis({ qty: it.qty, boxes: inPieces ? 0 : null }, it.unitsPerBox)
    .unitBasisQty;
}

export interface OrderEditTotalsInput {
  discount: number;
  discountBase: DiscountTaxBase;
  shipping: number;
  /** Today's rate in percent; undefined while unread, like the two below. */
  taxPercent?: number;
  isTaxExempt?: boolean;
  categories?: readonly TrackedCategory[];
  products: readonly LineProduct[];
}

/**
 * W-3683: the edited order's figures as the save works them out (`editedOrderTotals`, `recomputeLineCategoryTaxes`). Tax and
 * total are null while a read they need is missing, and the subtotal too when a line's free units hang on one.
 */
export function orderEditTotals(
  items: readonly (EditItemState & { priceToday?: number | null })[],
  stored: readonly StoredLine[],
  o: OrderEditTotalsInput,
) {
  let known = o.taxPercent !== undefined && o.isTaxExempt !== undefined;
  const lines = items
    .filter((it) => !it.cancelled)
    .map((it) => {
      const source = rateSource(it, stored, o.products);
      if (!o.isTaxExempt && (!source || (needsLiveCategory(source) && !o.categories)))
        known = false;
      const subtotal = savedSubtotal(it, storedOf(it, stored));
      const levy = recomputeCategoryTax(
        {
          ...source,
          storedAmount: source?.categoryTaxAmount,
          unitBasisQty: linePieces(it, storedOf(it, stored)),
          lineSubtotal: subtotal,
        },
        o.categories?.find((c) => c.id === source?.trackedCategoryId),
      );
      return { subtotal, taxRate: (o.taxPercent ?? 0) / 100, categoryTaxAmount: levy.amount };
    });
  const totals = sumInvoiceTotals(lines, { ...o, discountBase: o.discountBase });
  if (items.some((it) => !it.cancelled && editLineFreeUnits(it) === null))
    return { subtotal: null, categoryTax: 0, regularTax: null, total: null };
  return known ? totals : { ...totals, regularTax: null, total: null };
}
