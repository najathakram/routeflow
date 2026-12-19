import { computeInvoiceLineTotal } from "./invoice-totals";
import { computeLineSubtotal, lineAmbiguityDetail, roundMoney } from "./pricing";
import { showOriginalPrice } from "./show-original-price";

/** The stored line facts a discount is read from (an invoice line as captured). */
export interface LineDiscountInput {
  /** The stored line subtotal: what was actually charged (after free units and manual discount). */
  storedSubtotal: number;
  /** Price per selling unit as charged (a BOX price on a boxed line). */
  unitPrice: number;
  /** The list price before a promotion or override; null when the line was not re-priced. */
  originalPrice: number | null;
  priceType?: string | null;
  /** The stored manual line discount amount (already taken off the stored subtotal). */
  discount: number | null;
  qty: number;
  boxes: number | null;
  pieces: number | null;
  unitsPerBox: number | null;
  /** BUY_N_GET_M free selling units on the line; null/0 for every other line. */
  freeUnits: number | null;
}

/**
 * W-1498: the money the buyer did not pay on one line, read back from its stored facts: the line at
 * its shown base price (the list price when the documents show it, else the charged unit price)
 * minus what was actually charged. One rule for every reader (L-427); the list-shown predicate is
 * `showOriginalPrice`, the same one the invoice PDF and receipts use.
 *
 * - Ambiguous legacy shapes: component formula, every subtotal on the SAME stored shape.
 * - A stored line that agrees with the formula (within a telescoped cent): base minus formula, and
 *   0 for a full-price line (no cent noise).
 * - A stored line that disagrees (a capped partial bill of a BOGO line): base minus stored, falling
 *   back to the component formula if that would be negative.
 */
export function lineDiscountOf(input: LineDiscountInput): number {
  const shape = {
    qty: Number(input.qty),
    boxes: input.boxes,
    pieces: input.pieces,
    unitsPerBox: input.unitsPerBox,
  };
  const unitPrice = Number(input.unitPrice) || 0;
  const manual = Math.max(0, Number(input.discount ?? 0) || 0);
  const freeUnits = Math.max(0, Number(input.freeUnits ?? 0) || 0);
  const listShown = showOriginalPrice(
    { unitPrice, originalPrice: input.originalPrice, priceType: input.priceType },
    false,
  );
  const listPrice = listShown ? Number(input.originalPrice) : unitPrice;
  const cls = (price: number, free = 0) =>
    computeLineSubtotal({ ...shape, unitPrice: price, freeUnits: free });

  const components = () =>
    manual +
    (listShown ? Math.max(0, cls(listPrice) - cls(unitPrice)) : 0) +
    (cls(unitPrice) - cls(unitPrice, freeUnits));

  if (lineAmbiguityDetail(shape) != null) return roundMoney(Math.max(0, components()));

  const recomputed = computeInvoiceLineTotal({ ...shape, unitPrice, freeUnits, discount: manual });
  const baseAmount = cls(listPrice);
  const stored = Number(input.storedSubtotal) || 0;

  if (Math.abs(roundMoney(stored - recomputed)) <= 0.01) {
    if (!listShown && manual <= 0 && freeUnits <= 0) return 0;
    return roundMoney(Math.max(0, baseAmount - recomputed));
  }
  const residual = baseAmount - stored;
  if (residual >= 0) return roundMoney(residual);
  return roundMoney(Math.max(0, components()));
}
