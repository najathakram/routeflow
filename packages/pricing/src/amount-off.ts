import { roundMoney } from "./pricing";
import { formatReceiptMoney } from "./receipt-line-detail";

/**
 * W-1764: the one amount-off rule. A typed dollar amount off ONE selling unit resolves to a net unit price, or is
 * refused. An amount above the price is refused, never clamped to 0; an amount equal to the price is allowed (0.00).
 */
export type AmountOffResult =
  | { ok: true; unitPrice: number }
  | { ok: false; refused: "NEGATIVE" }
  | { ok: false; refused: "AMOUNT_OVER_PRICE"; max: number };

/** Dollars off ONE selling unit. `anchorPrice` = the price the amount comes off; the caller passes its own lens anchor. */
export function resolveAmountOff(amountOff: number, anchorPrice: number): AmountOffResult {
  if (amountOff < 0) return { ok: false, refused: "NEGATIVE" };
  const max = roundMoney(anchorPrice);
  if (amountOff > max) return { ok: false, refused: "AMOUNT_OVER_PRICE", max };
  return { ok: true, unitPrice: roundMoney(Math.max(0, anchorPrice - amountOff)) };
}

/** The one sentence a refused amount shows. */
export function amountOverPriceText(max: number): string {
  return `That's more than the price. Enter ${formatReceiptMoney(max)} or less.`;
}
