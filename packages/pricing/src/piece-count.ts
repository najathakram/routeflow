import { normalizeBoxesPieces } from "./pricing";
import { namesBase, PIECE_LABEL } from "./unit-levels";

/**
 * W-3898: a standing order or recurring invoice line whose `unitLabel` is "Piece" counts PIECES, whatever box size its
 * product has now. The mark is always this one word, never the business's own ("bottle"): renaming that must not turn the
 * pieces back into boxes. A line without it counts selling units, as every stored line does.
 */
export function countsPieces(line: { unitLabel?: string | null }): boolean {
  return namesBase({ pricePerUnit: 0 }, line.unitLabel ?? "");
}

/** The boxes and pieces of a marked line at the LIVE box size; null: no mark, no box, or not a whole number of pieces. */
export function pieceCountSplit(
  line: { qty: unknown; unitLabel?: string | null },
  livePack: unknown,
): { boxes: number; pieces: number } | null {
  const pieces = Number(line.qty);
  const unitsPerBox = Math.trunc(Number(livePack ?? 0));
  if (!countsPieces(line) || !(unitsPerBox > 1) || !(pieces > 0) || pieces % 1) return null;
  const split = normalizeBoxesPieces({ pieces, unitsPerBox });
  return { boxes: split.boxes ?? 0, pieces: split.pieces ?? 0 };
}

/**
 * The mark of ONE line, spread into each copy of it (row, window, save); no mark, no field. Never take it from another
 * line of the same product: a list can hold 2 boxes and 10 pieces of one.
 */
export function pieceMark(line: { unitLabel?: string | null }): { unitLabel?: string } {
  return countsPieces(line) ? { unitLabel: PIECE_LABEL } : {};
}
