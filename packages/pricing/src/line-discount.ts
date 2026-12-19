import { computeLineSubtotal, roundMoney } from "./pricing";

/** The stored line facts a discount is read from (an invoice line as captured). */
export interface LineDiscountInput {
  /** Price per selling unit as charged (a BOX price on a boxed line). */
  unitPrice: number;
  /** The list price before a promotion or override; null when the line was not re-priced. */
  originalPrice: number | null;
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
 * W-1498: the money the buyer did not pay on one line, read back from its stored facts.
 * A stored line subtotal is `computeLineSubtotal(unitPrice, freeUnits) − discount`, so the total
 * given away is the stored manual discount plus the price saving: the list subtotal (at
 * `originalPrice`, no free units) minus the charged subtotal (at `unitPrice`, with free units).
 * Both sides go through `computeLineSubtotal`, so a boxed line is priced by its box split, never
 * `qty × unitPrice`. A saving below zero (a line sold ABOVE its list price) counts as 0.
 */
export function lineDiscountOf(input: LineDiscountInput): number {
  const shape = {
    qty: Number(input.qty),
    boxes: input.boxes,
    pieces: input.pieces,
    unitsPerBox: input.unitsPerBox,
  };
  const unitPrice = Number(input.unitPrice) || 0;
  const listPrice =
    input.originalPrice != null && Number.isFinite(Number(input.originalPrice))
      ? Number(input.originalPrice)
      : unitPrice;
  const listSubtotal = computeLineSubtotal({ ...shape, unitPrice: listPrice });
  const chargedSubtotal = computeLineSubtotal({
    ...shape,
    unitPrice,
    freeUnits: Number(input.freeUnits ?? 0),
  });
  const saving = Math.max(0, listSubtotal - chargedSubtotal);
  const manual = Math.max(0, Number(input.discount ?? 0) || 0);
  return roundMoney(manual + saving);
}
