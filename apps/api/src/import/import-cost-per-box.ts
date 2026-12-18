import { pieceCostFromSellingUnit, roundMoney, roundUnitCost, savesAs } from "@routeflow/pricing";

/**
 * W-2407: the product import's optional "Cost per box" column. The one place a box cost becomes a per-piece
 * `standardCost`, so the dry run, the update diff, the regroup write and the create dto all see the same figure (L-425,
 * L-406). It divides only through `pieceCostFromSellingUnit`, never sends `per`, and leaves `averageCost` alone (SA-136).
 */
type Row = Record<string, unknown>;

/** The most one piece may cost: the Decimal(10,4) column's own bound (the same figure as the Cost cell's). */
const MAX_PIECE_COST = 999_999.9999;

export const COST_PER_BOX_NEEDS_PACK =
  "Cost per box needs Units Per Box. Add it to this row or to the product, or put the cost of one piece in Cost.";

export interface CostPerBoxResult {
  /** The row was handed to `skip` with the reason: nothing more is done with it. */
  refused: boolean;
  /** Informational lines for the row, shown beside its plan. */
  notes: string[];
  /** The box cell as typed, when the row carried one: the warnings then speak of the box, not of Cost. */
  cell?: string;
}

/** Where the pack comes from when the row's own cell is blank: the stored product, or the family a variant joins. */
export interface PackSource {
  stored?: unknown;
  family?: Promise<Row | null> | null;
}

/**
 * Turns the row's `costPerBox` cell into `standardCost` (per piece), in `values`, before any write door reads them.
 * `n` is the pack the row leaves with: its own Units Per Box cell, else the stored pack (update), else the family's
 * (variant create). No pack, 0 or below 1: the row is refused, never divided and never stored as the box figure.
 */
export async function applyBoxCost(
  values: Row,
  pack: PackSource,
  skip: (reason: string) => void,
): Promise<CostPerBoxResult> {
  const cell = values.costPerBox as string | undefined;
  delete values.costPerBox;
  if (cell === undefined) return { refused: false, notes: [] };

  const own = values.unitsPerBox as number | undefined;
  const fromFamily = own === undefined && pack.stored == null ? await pack.family : null;
  const n = Number(own ?? pack.stored ?? fromFamily?.unitsPerBox);
  const refuse = (reason: string): CostPerBoxResult => {
    skip(reason);
    return { refused: true, notes: [] };
  };
  if (!Number.isFinite(n) || n < 1) return refuse(COST_PER_BOX_NEEDS_PACK);

  const piece = pieceCostFromSellingUnit(cell, n);
  if (piece > MAX_PIECE_COST) {
    return refuse(
      `Cost per box ${cell} / ${n} = ${piece} per piece. The cost of one piece must be ${MAX_PIECE_COST} or less.`,
    );
  }
  const cost = values.standardCost as number | undefined;
  if (cost !== undefined && roundUnitCost(cost) !== roundUnitCost(piece)) {
    return refuse(
      `Cost ${cost} and Cost per box ${cell} don't match: ${cell} / ${n} = ${piece} per piece. Fill in only one of them.`,
    );
  }
  values.standardCost = piece;

  const notes: string[] = [];
  if (own === undefined) {
    const whose = fromFamily ? "the family's" : "this product's";
    notes.push(
      `Cost per box ${cell} was divided by ${whose} Units Per Box (${n}): ${piece} per piece.`,
    );
  }
  if (savesAs(cell, n) !== roundMoney(Number(cell))) {
    notes.push(
      `Cost per box ${cell} is saved as ${piece} per piece, which shows as ${savesAs(cell, n).toFixed(2)} per box.`,
    );
  }
  return { refused: false, notes, cell };
}
