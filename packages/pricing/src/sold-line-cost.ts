/** One answer to "boxes or pieces": `pack` = how many of today's pieces one cost from before it was for (1: one piece). */
export interface CostPackAnswer {
  at: Date;
  pack: number;
}

/** A stored product cost. `writtenAt` is when the row was made, never the date it counts for. */
export interface StoredCost {
  cost: number;
  writtenAt: Date;
  /** The row a pack answer wrote itself, stamped beside that answer in one transaction. */
  byAnswer: boolean;
}

/**
 * W-1999: the ONE cost of a sold line: its pieces in today's count times the cost of one. A cost's unit belongs to the cost
 * row, never to the sale's date: a cost per box counts for a box until an answer written after it. An answer's own row is
 * already in the new unit. Unrounded; the caller rounds its sum.
 */
export function soldLineCost(
  pieces: number,
  { cost, writtenAt, byAnswer }: StoredCost,
  answers: readonly CostPackAnswer[],
): number {
  const apart = (a: CostPackAnswer) => Math.abs(a.at.getTime() - writtenAt.getTime());
  const own = byAnswer ? answers.reduce((n, a) => (apart(a) < apart(n) ? a : n), answers[0]) : null;
  const since = own?.at ?? writtenAt;
  return (pieces * cost) / answers.reduce((f, a) => (a.at > since ? f * a.pack : f), 1);
}
