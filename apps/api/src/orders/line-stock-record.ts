/** W-3345: `pieces` that left the shelf for a line (below 0: came back). `fresh`: none of its goods were out before. */
export interface LineMove {
  id: string;
  pieces: number;
  fresh?: boolean;
  /** The product's pack today, 1 = none; stored when the line's first goods leave. */
  pack?: number | null;
}

/** The pack goods leave in: the line's own, else the product's, else 1 for none. */
export const packToday = (own: unknown, live: unknown): number => Number(own ?? live) || 1;

/**
 * W-3345: writes `outPieces` and `packAtSale` in the transaction of the SALE rows. Called only by order-stock.ts.
 * Nothing reads them yet. An empty `outPieces` (sold before the release) stays empty, unless nothing of the line can be out.
 */
export async function recordLineMoves(db: any, moves: LineMove[]): Promise<void> {
  // A substituted line is in both rounds: its old goods come off before the new ones go on.
  for (const fresh of [false, true]) {
    const round = moves.filter((m) => !!m.fresh === fresh && (fresh || m.pieces !== 0));
    if (round.length === 0) continue;
    await db.$executeRaw`
      UPDATE "OrderItem" i
      SET "packAtSale" = CASE WHEN v.pieces > 0 AND COALESCE(i."outPieces", 0) = 0 THEN v.pack ELSE i."packAtSale" END,
          "outPieces" = COALESCE(i."outPieces", 0) + v.pieces
      FROM unnest(
        ${round.map((m) => m.id)}::text[],
        ${round.map((m) => String(m.pieces))}::numeric[],
        ${round.map((m) => m.pack ?? null)}::int[]
      ) AS v(id, pieces, pack)
      WHERE i.id = v.id AND (i."outPieces" IS NOT NULL OR (${fresh} AND i."deliveredQty" = 0))`;
  }
}
