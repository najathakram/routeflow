import { normalizeBoxesPieces } from "@routeflow/pricing";

/**
 * W-2776: a line added with a bare quantity of a boxed product (a tap, a pick, a shared code, the stop approval) is
 * that many BOXES, and is stored saying so: boxes, 0 pieces, qty in pieces. Money, tax and stock are the same as the
 * bare shape; readers (counts, returns, a later repack) can only use the split. No pack, or not a whole number of
 * boxes (there is no box count to file): the line stays bare, both halves null.
 */
export function addedBoxSplit(qty: number, unitsPerBox: number) {
  const whole = unitsPerBox > 1 && Number.isInteger(qty) && qty > 0;
  return whole
    ? normalizeBoxesPieces({ boxes: qty, pieces: 0, unitsPerBox })
    : { qty, boxes: null, pieces: null };
}

/**
 * A diff-added line's quantity shape. A typed split wins; an all-zero one is "box entry not used" (see `create()`), so
 * it never masks a real qty.
 */
export function addedLineShape(
  item: { qty?: number | null; boxes?: number | null; pieces?: number | null },
  unitsPerBox: number,
): { qty: number; boxes: number | null; pieces: number | null } {
  const boxes = item.boxes ?? null;
  const pieces = item.pieces ?? null;
  if ((boxes ?? 0) > 0 || (pieces ?? 0) > 0)
    return { qty: (boxes ?? 0) * (unitsPerBox || 0) + (pieces ?? 0), boxes, pieces };
  return addedBoxSplit(item.qty ?? 0, unitsPerBox);
}
