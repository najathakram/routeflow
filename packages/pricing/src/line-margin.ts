import { roundMoney } from "./pricing";

export interface LineMargin {
  costOfSale: number;
  margin: number;
  marginFraction: number | null;
}

/**
 * W-1498: margin on one sold line. `pieces` comes from the line's own evidence (never a qty that
 * may count boxes); `pieceCost` is the cost per piece at the sale day. Null when either is unknown.
 */
export function lineMarginAtCost(input: {
  lineTotal: number;
  pieces: number | null;
  pieceCost: number | null;
}): LineMargin | null {
  const { lineTotal, pieces, pieceCost } = input;
  if (
    pieces == null ||
    pieceCost == null ||
    !Number.isFinite(pieces) ||
    !Number.isFinite(pieceCost)
  ) {
    return null;
  }
  const costOfSale = roundMoney(pieces * pieceCost);
  const margin = roundMoney(Number(lineTotal) - costOfSale);
  const marginFraction =
    Number(lineTotal) > 0 ? Math.round((margin / Number(lineTotal)) * 10000) / 10000 : null;
  return { costOfSale, margin, marginFraction };
}
