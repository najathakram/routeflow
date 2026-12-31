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
 * The mark an edit keeps: a saved list replaces the stored lines and carries no unit, so a product that was counted in
 * pieces stays so. The server and the edit windows ask this same question, so the window shows what will be saved.
 */
export function keptPieceMark(
  stored: ReadonlyArray<{ productId?: string | null; unitLabel?: string | null }> | undefined,
  productId: string | null | undefined,
): { unitLabel?: string } {
  const kept = !!productId && stored?.some((s) => s.productId === productId && countsPieces(s));
  return kept ? { unitLabel: PIECE_LABEL } : {};
}
