import { computeInvoiceLineTotal, type InvoiceTotalsLine } from "@routeflow/pricing";
import type { LineItemState } from "./_components/use-sale-submit";

export function createEmptyItem(): LineItemState {
  return {
    key: Math.random().toString(36).slice(2),
    productId: undefined,
    description: "",
    qty: 1,
    unitPrice: 0,
    discount: 0,
    taxable: false,
  };
}

export function toTotalsLine(item: LineItemState): InvoiceTotalsLine {
  // Boxed lines go through the shared pricing helper (same as the backend + order builder).
  // A plain qty*unitPrice OVER-charges boxed lines by unitsPerBox, because qty is
  // total pieces while unitPrice is the box price (money-discipline rule).
  return {
    unitPrice: Number(item.unitPrice),
    qty: Number(item.qty),
    boxes: item.boxes ?? null,
    pieces: item.pieces ?? null,
    unitsPerBox: item.unitsPerBox ?? null,
    discount: Number(item.discount),
    taxable: item.taxable,
  };
}

/** One line's post-discount, boxed-aware, rounded total. */
export function lineTotal(item: LineItemState): number {
  return computeInvoiceLineTotal(toTotalsLine(item));
}
