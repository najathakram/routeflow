import { InvoiceStatus } from "@prisma/client";
import { computeCategoryTax, computeLineSubtotal } from "@routeflow/pricing";
import { discountModeOf } from "../common/discount-tax-mode";
import { sumInvoiceTotalsStrict } from "../common/money-invariants.util";
import { shouldSkipInPlaceResync } from "../orders/merge-idempotency";

/** W-3747: the prices typed on the order being edited and not saved yet, by order line. */
export interface EditedPrices {
  orderId: string;
  prices: ReadonlyMap<string, number>;
  /** The order is billed in part: the save re-prices its drafts and leaves the invoices already sent (SA-760). */
  draftsOnly: boolean;
}

export async function editedPricesOf(
  db: any,
  dto: {
    editingOrderId?: string;
    editedPrices?: ReadonlyArray<{ orderItemId: string; unitPrice: number }>;
  },
  invoiceLed: () => Promise<boolean>,
): Promise<EditedPrices | undefined> {
  if (!dto.editingOrderId || !dto.editedPrices?.length) return undefined;
  const lines = await db.orderItem.findMany({
    where: { orderId: dto.editingOrderId, status: { not: "CANCELLED" } },
    select: { qty: true, invoicedQty: true },
  });
  return {
    orderId: dto.editingOrderId,
    prices: new Map(dto.editedPrices.map((p) => [p.orderItemId, p.unitPrice])),
    draftsOnly: shouldSkipInPlaceResync(lines) && !(await invoiceLed()),
  };
}

/** An invoice as the save will leave it: the edited lines at their new price, and the tax that follows. Nothing is written. */
export function atEditedPrices<T extends { orderId: string | null; status: string; items: any[] }>(
  inv: T & Record<string, any>,
  edited: EditedPrices | undefined,
  isTaxExempt: boolean,
): T {
  if (inv.orderId !== edited?.orderId) return inv;
  if (edited.draftsOnly && inv.status !== InvoiceStatus.DRAFT) return inv;
  const newPriceOf = (it: any) => edited.prices.get(it.orderItemId) ?? Number(it.unitPrice);
  if (inv.items.every((it) => newPriceOf(it) === Number(it.unitPrice))) return inv;
  const items = inv.items.map((it) => {
    const unitPrice = newPriceOf(it);
    if (unitPrice === Number(it.unitPrice)) return it;
    const { boxes, pieces, unitsPerBox, promoFreeUnits: freeUnits } = it;
    const qty = Number(it.qty);
    const subtotal = computeLineSubtotal({ unitPrice, qty, boxes, pieces, unitsPerBox, freeUnits });
    const levy = {
      taxType: it.categoryTaxType,
      rate: Number(it.categoryTaxRate),
      priceIncludesTax: !!it.categoryPriceIncludesTax,
      unitBasisQty: 0,
      lineSubtotal: subtotal,
    };
    // only a levy on the price moves with it
    const moved = !isTaxExempt && it.categoryTaxType === "PERCENT_OF_SALE";
    const categoryTaxAmount = moved ? computeCategoryTax(levy) : it.categoryTaxAmount;
    return { ...it, unitPrice, subtotal, categoryTaxAmount };
  });
  const { subtotal, tax } = sumInvoiceTotalsStrict(items, {
    discount: Number(inv.discount ?? 0),
    shipping: Number(inv.shippingFee ?? 0),
    isTaxExempt,
    discountBase: discountModeOf(inv),
  });
  return { ...inv, items, subtotal, taxAmount: tax };
}
