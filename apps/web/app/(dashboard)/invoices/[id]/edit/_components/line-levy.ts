import {
  computeInvoiceLineTotal,
  needsLiveCategory,
  recomputeCategoryTax,
  regulatedUnitBasis,
  type InvoiceTotalsLine,
} from "@routeflow/pricing";
import type { Invoice } from "@/lib/api/invoices";
import { useTrackedCategories, type TrackedCategory } from "@/lib/api/tracked-categories";
import type { LineItemState } from "./edit-body";

type StoredItem = NonNullable<Invoice["items"]>[number];

/**
 * W-3746: a line's category tax as the save works it out (`rowLevy` in invoice-edit-plan.ts): a stored line at its own rate,
 * a new line or another product at its category's rate today. A line that still says what is stored keeps the stored amount.
 */
export function lineLevy(
  it: LineItemState,
  priced: InvoiceTotalsLine,
  stored: StoredItem | undefined,
  category?: TrackedCategory,
): number {
  const lineSubtotal = computeInvoiceLineTotal(priced);
  // a unit line's count is Cases until its stored split is read: the tax counts pieces
  const factor =
    it.unitLabel && priced.boxes == null
      ? Number(it.unitFactor ?? it.storedLine?.unitsPerBox ?? 1) || 1
      : 1;
  const newPrice = !!stored && Number(it.unitPrice) !== Number(stored.unitPrice);
  const { unitBasisQty } = regulatedUnitBasis(
    { ...priced, qty: priced.qty * factor, unitLabel: it.unitLabel },
    it.storedPack ?? (newPrice ? stored.packAtNewPrice : undefined), // W-3985: as the save counts it
  );
  const storedBasis =
    stored &&
    regulatedUnitBasis({ ...stored, qty: Number(stored.qty) }, stored.unitsPerBox).unitBasisQty;
  if (stored && lineSubtotal === Number(stored.subtotal) && unitBasisQty === storedBasis)
    return Number(stored.categoryTaxAmount ?? 0);
  return recomputeCategoryTax(
    {
      ...(stored ?? { trackedCategoryId: it.trackedCategoryId }),
      storedAmount: stored?.categoryTaxAmount,
      unitBasisQty,
      lineSubtotal,
    },
    category,
  ).amount;
}

/** `lineLevy` for the form's lines; today's rates are read only when a line needs them. */
export function useLineLevy(items: LineItemState[], rows: StoredItem[] = []) {
  const rowOf = (it: LineItemState) =>
    rows.find((r) => r.id === it.id && r.productId === it.productId);
  const { data } = useTrackedCategories(undefined, {
    enabled: items.some((it) => needsLiveCategory(rowOf(it) ?? it)),
  });
  return (it: LineItemState, priced: InvoiceTotalsLine) => {
    const row = rowOf(it);
    const id = (row ?? it).trackedCategoryId;
    return lineLevy(
      it,
      priced,
      row,
      data?.find((c) => c.id === id),
    );
  };
}
