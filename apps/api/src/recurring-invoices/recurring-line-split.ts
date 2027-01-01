import {
  countsPieces,
  normalizeBoxesPieces,
  pieceCountSplit,
  roundMoney,
} from "@routeflow/pricing";

/**
 * B646 — a recurring template line is a PACK COUNT (A0: `unitLabel` null = the pack): the operator types
 * BOXES against a per-box price. Handed to `invoicesService.create` as a bare `qty`, the line was stored with
 * qty = boxes in the pieces column (COGS and the levy basis understated by unitsPerBox). Generation is a
 * NEW sale, so the LIVE pack at generation time is the right one (Senior Architect `buildLine` contract);
 * the split makes the builder derive `qty = boxes x pack`, the prorated subtotal and the pieces basis.
 *
 * Returns the `{ boxes, pieces }` to pass, or null when the line is not a boxed pack count (a non-boxed or
 * freeform product, a selling-unit line) or its qty is not a whole number of pieces (kept as today).
 * W-3898: a line marked as a piece count is N pieces of the live pack (`pieceCountSplit`).
 */
export function recurringLineSplit(
  line: { productId: string | null; qty: unknown; unitLabel?: string | null },
  livePack: number | null | undefined,
): { boxes: number; pieces: number } | null {
  const pack = Math.trunc(Number(livePack ?? 0));
  if (!line.productId || pack <= 1) return null;
  const counted = pieceCountSplit(line, pack);
  if (counted || line.unitLabel) return counted;
  const qty = Number(line.qty);
  if (!Number.isFinite(qty) || qty <= 0) return null;
  // qty counts BOXES here (a box-aware count, never pieces), so the B661 guard's piece-qty x pack rule
  // (no-second-legacy-line-pieces.spec.ts) does not apply: the whole boxes plus the fraction of one box as
  // loose pieces. 1.5 of a 12-pack is 1 box + 6 pieces; 1.3 of 12 is not a whole piece count.
  const wholeBoxes = Math.floor(qty);
  const looseExact = (qty - wholeBoxes) * pack;
  const loosePieces = Math.round(looseExact);
  if (Math.abs(looseExact - loosePieces) > 1e-6) return null;
  // The box/piece rollover is @routeflow/pricing's (no mirror).
  const { boxes, pieces } = normalizeBoxesPieces({
    boxes: wholeBoxes,
    pieces: loosePieces,
    unitsPerBox: pack,
  });
  return { boxes: boxes ?? 0, pieces: pieces ?? 0 };
}

/**
 * IF-1S.R PR 1: a boxed pack-count line whose qty is not a whole number of pieces of the live pack. It has no split, so a
 * run stores its qty in the pieces column as today (`boxedSplitOrWarn` logs it); a sale cannot carry that. The ONE test:
 * the run's warning and the recurring sale shape (PARTIAL_BOX) both ask it.
 */
export function isPartialBoxLine(
  line: { productId: string | null; qty: unknown; unitLabel?: string | null },
  livePack: number | null | undefined,
): boolean {
  return (
    !recurringLineSplit(line, livePack) &&
    !!line.productId &&
    (!line.unitLabel || countsPieces(line)) &&
    Number(livePack ?? 0) > 1 &&
    Number(line.qty) > 0
  );
}

/**
 * W-3898: a run's price for one of the line's `qty`. 2.5 marked pieces have no split into boxes and pieces, so they bill at
 * the price of a piece: 2.5 at 12.00 for 24 is 1.25, never 2.5 boxes.
 */
export function runUnitPrice(
  line: { productId: string | null; qty: unknown; unitLabel?: string | null; unitPrice: unknown },
  livePack: number | null | undefined,
): number {
  const price = Number(line.unitPrice);
  return countsPieces(line) && isPartialBoxLine(line, livePack)
    ? roundMoney(price / Number(livePack))
    : price;
}
