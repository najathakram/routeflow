import { BadRequestException } from "@nestjs/common";
import type { ImportCostRow, ImportNote } from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { MAX_STANDARD_COST } from "./import-columns";
import {
  boxCostDividedNote,
  boxCostSavedAsNote,
  pieceCostKeptNote,
  pieceCostNotReadNote,
  pieceCostNotUsedNote,
  pieceCostTooHighNote,
} from "./import-notes";
import {
  UNIT_ASK_TOLERANCE,
  costPerSellingUnit,
  costUnitAsk,
  pieceCostFromSellingUnit,
  roundMoney,
  roundUnitCost,
  savesAs,
} from "@routeflow/pricing";

/**
 * W-2407: the product import's optional "Cost per box" column. The one place a box cost becomes a per-piece
 * `standardCost`, so the dry run, the update diff, the regroup write and the create dto all see the same figure (L-425,
 * L-406). It divides only through `pieceCostFromSellingUnit`, never sends `per`, and leaves `averageCost` alone (SA-136).
 */
type Row = Record<string, unknown>;

export const COST_PER_BOX_NEEDS_PACK =
  "Cost per box needs Units Per Box. Add it to this row or to the product, or put the cost of one piece in Cost.";

export interface CostPerBoxResult {
  /** The row was handed to `skip` with the reason: nothing more is done with it. */
  refused: boolean;
  /** Informational lines for the row, shown beside its plan. */
  notes: ImportNote[];
  /** The box cell as typed, when the row carried one: the warnings then speak of the box, not of Cost. */
  cell?: string;
}

/** Where the pack comes from when the row's own cell is blank: the stored product, or the family a variant joins. */
export interface PackSource {
  /** The row's number in the file. */
  row: number;
  stored?: Row;
  family?: () => Promise<Row | null>;
}

/** The `costRows` form field, "2,13": the rows whose Cost the person chose to read as a box cost; blank = none. */
export function parseCostRows(raw: string | undefined): number[] | undefined {
  if (!raw) return undefined;
  if (!/^\d+(,\d+)*$/.test(raw)) {
    throw new BadRequestException({
      code: API_ERROR_CODES.IMPORT_COST_ROWS_INVALID,
      message: 'costRows must be row numbers, such as "2,13"',
    });
  }
  return raw.split(",").map(Number);
}

/**
 * W-3297: one run's list of Costs that look like the cost of a whole box. It judges the cell, not whether the product
 * changes, so a file that repeats a wrong stored cost is listed too. Only a row the person chose is divided: no figure
 * can tell a box cost from a real piece cost over a stored cost that was divided by mistake.
 */
export class BoxCostRows {
  private readonly listed: Omit<ImportCostRow, "name">[] = [];

  constructor(private readonly chosen: number[] = []) {}

  /** Is this row's Cost read as a box cost? Lists it when it may be one. */
  isBox(row: number, cost: number, pack: number, price: number, stored?: Row): boolean {
    if (!(pack > 1) || !(cost > 0)) return false;
    const box = this.chosen.includes(row);
    const lastReceivePieceCost = stored?.averageCost == null ? null : Number(stored.averageCost);
    const ask =
      price > 0 &&
      costUnitAsk({ pieceCost: cost, factor: pack, levelPrice: price, lastReceivePieceCost });
    if (box || (ask && ask.alt < ask.asTyped)) {
      this.listed.push(
        box
          ? { row, per: "box", piece: boxToPiece(String(cost), pack), box: cost }
          : {
              row,
              per: "piece",
              piece: roundUnitCost(cost),
              box: roundMoney(costPerSellingUnit(cost, pack)),
            },
      );
    }
    return box;
  }

  /** The result's `costRows`, or nothing. A row the import leaves out isn't listed. */
  result(plans: readonly { row: number; label: string; action: string }[]): {
    costRows?: ImportCostRow[];
  } {
    const names = new Map(plans.filter((p) => p.action !== "skip").map((p) => [p.row, p.label]));
    const costRows = this.listed.flatMap((r) =>
      names.has(r.row) ? [{ ...r, name: names.get(r.row)! }] : [],
    );
    return costRows.length ? { costRows } : {};
  }
}

/** The one division: the figure a box cost is saved as. */
const boxToPiece = (cell: string, pack: number) =>
  roundUnitCost(pieceCostFromSellingUnit(cell, pack));

/**
 * Turns the row's `costPerBox` cell, or a Cost the person chose as a box cost, into `standardCost` (per piece), in
 * `values`, before any write door reads them.
 * `n` is the pack the row leaves with: its own Units Per Box cell, else the stored pack (update), else the family's
 * (variant create). No pack, 0 or below 1: the row is refused, never divided and never stored as the box figure.
 * `pieceCost` is a fallback, read only when the row has neither of the others. It names its unit, so it is never listed or
 * divided. A figure above the selling price of one piece, or far from the stored cost, isn't saved: both
 * units can fit the price of a small pack (master never read the column).
 */
export async function applyBoxCost(
  values: Row,
  pack: PackSource,
  skip: (reason: string) => void,
  boxCosts: BoxCostRows,
): Promise<CostPerBoxResult> {
  const boxCell = values.costPerBox as string | undefined;
  delete values.costPerBox;
  const spare = values.pieceCost as number | null | undefined;
  delete values.pieceCost;
  const cost = values.standardCost as number | undefined;
  const fallback = boxCell === undefined && cost === undefined;
  if (fallback && spare == null) {
    return { refused: false, notes: spare === null ? [pieceCostNotReadNote] : [] };
  }
  const unused = (used: number) =>
    spare != null && roundMoney(spare) !== roundMoney(used)
      ? [pieceCostNotUsedNote(spare, used)]
      : [];

  const own = values.unitsPerBox as number | undefined;
  const { stored } = pack;
  const fromFamily = own === undefined && !stored ? await pack.family?.() : null;
  const n = Number(own ?? (stored ?? fromFamily)?.unitsPerBox ?? NaN);
  const price = Number(values.pricePerUnit ?? stored?.pricePerUnit ?? 0);
  if (fallback) {
    if (costUnitAsk({ pieceCost: spare!, factor: n, levelPrice: price })) {
      return { refused: false, notes: [pieceCostTooHighNote(spare!, n, price)] };
    }
    const before = Number(stored?.standardCost) || Number(stored?.averageCost) || 0;
    const far = before > 0 && Math.abs(spare! - before) > UNIT_ASK_TOLERANCE * before;
    if (far) {
      return { refused: false, notes: [pieceCostKeptNote(spare!, before)] };
    }
    values.standardCost = spare;
    return { refused: false, notes: [] };
  }
  if (boxCell === undefined && !boxCosts.isBox(pack.row, cost!, n, price, stored)) {
    return { refused: false, notes: unused(cost!) };
  }
  const cell = boxCell ?? String(cost);
  const refuse = (reason: string): CostPerBoxResult => {
    skip(reason);
    return { refused: true, notes: [] };
  };
  if (!Number.isFinite(n) || n < 1) return refuse(COST_PER_BOX_NEEDS_PACK);

  const piece = boxToPiece(cell, n);
  if (piece > MAX_STANDARD_COST) {
    return refuse(
      `Cost per box ${cell} / ${n} = ${piece} per piece. The cost of one piece must be ${MAX_STANDARD_COST} or less.`,
    );
  }
  if (boxCell !== undefined && cost !== undefined && roundUnitCost(cost) !== roundUnitCost(piece)) {
    return refuse(
      `Cost ${cost} and Cost per box ${cell} don't match: ${cell} / ${n} = ${piece} per piece. Fill in only one of them.`,
    );
  }
  values.standardCost = piece;

  const notes: ImportNote[] = unused(piece);
  if (boxCell !== undefined && own === undefined) {
    const whose = fromFamily ? "the family's" : "this product's";
    notes.push(boxCostDividedNote(cell, whose, n, piece));
  }
  const shows = roundMoney(savesAs(cell, n));
  if (shows !== roundMoney(Number(cell))) notes.push(boxCostSavedAsNote(cell, piece, shows));
  return { refused: false, notes, cell };
}
