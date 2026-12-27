import type { ImportCostIsPer, ImportCostQuestion, ImportNote } from "@routeflow/types";
import { MAX_STANDARD_COST } from "./import-columns";
import {
  boxCostDividedNote,
  boxCostSavedAsNote,
  pieceCostLooksBoxedNote,
  pieceCostNotReadNote,
  pieceCostNotUsedNote,
} from "./import-notes";
import {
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

/** The answers a caller may send, for the controller's check (the API can't value-import @routeflow/types). */
export const COST_IS_PER: { [K in ImportCostIsPer]: K } = {
  box: "box",
  "box-doubtful": "box-doubtful",
  piece: "piece",
};

/**
 * W-3297: one run's question about the Cost column. It judges the cell, not whether the product changes, so a file that
 * repeats a wrong stored cost still asks. The answer only decides whether `applyBoxCost` reads the cell as a box cost.
 */
export class CostQuestion {
  private readonly seen: (ImportCostQuestion["example"] & { row: number; doubtful: boolean })[] =
    [];

  constructor(private readonly answer?: ImportCostIsPer) {}

  /** Notes a boxed row's Cost, and says how the answer reads it. `open`: it looks wrong and nobody answered. */
  read(row: number, cost: number, pack: number, values: Row, stored?: Row) {
    const as = { box: false, open: false, price: 0 };
    if (!(pack > 1) || !(cost > 0)) return as;
    const price = Number(values.pricePerUnit ?? stored?.pricePerUnit ?? 0);
    const average = stored?.averageCost == null ? null : Number(stored.averageCost);
    const ask =
      price > 0
        ? costUnitAsk({
            pieceCost: cost,
            factor: pack,
            levelPrice: price,
            lastReceivePieceCost: average,
          })
        : null;
    const doubtful = ask !== null && ask.alt < ask.asTyped;
    this.seen.push({ row, cost, pack, price, doubtful });
    as.box = this.answer === "box" || (this.answer === "box-doubtful" && doubtful);
    return { ...as, open: doubtful && !this.answer, price };
  }

  /** The result's `costQuestion`, or nothing. A row the import leaves out isn't counted. */
  result(plans: readonly { row: number; action: string }[]): { costQuestion?: ImportCostQuestion } {
    const leftOut = new Set(plans.filter((p) => p.action === "skip").map((p) => p.row));
    const boxed = this.seen.filter((r) => !leftOut.has(r.row));
    const doubtful = boxed.filter((r) => r.doubtful);
    const first = doubtful[0] ?? (this.answer && boxed[0]);
    if (!first) return {};
    return {
      costQuestion: {
        ...(this.answer ? { answer: this.answer } : {}),
        doubtful: doubtful.length,
        boxed: boxed.length,
        example: { cost: first.cost, pack: first.pack, price: first.price },
      },
    };
  }
}

/**
 * Turns the row's `costPerBox` cell, or a Cost the person said is per box, into `standardCost` (per piece), in
 * `values`, before any write door reads them.
 * `n` is the pack the row leaves with: its own Units Per Box cell, else the stored pack (update), else the family's
 * (variant create). No pack, 0 or below 1: the row is refused, never divided and never stored as the box figure.
 * `pieceCost` is a fallback: only when the row has neither of the others is it read, and then as Cost, question and all.
 * Until the question is answered a figure too high for one piece isn't saved from it (master never read the column).
 */
export async function applyBoxCost(
  values: Row,
  pack: PackSource,
  skip: (reason: string) => void,
  question: CostQuestion,
): Promise<CostPerBoxResult> {
  const boxCell = values.costPerBox as string | undefined;
  delete values.costPerBox;
  let spare = values.pieceCost as number | null | undefined;
  delete values.pieceCost;
  const fallback = boxCell === undefined && values.standardCost === undefined;
  if (fallback) {
    if (spare == null)
      return { refused: false, notes: spare === null ? [pieceCostNotReadNote] : [] };
    values.standardCost = spare;
    spare = undefined;
  }
  const cost = values.standardCost as number | undefined;
  const unused = (used: number) =>
    spare != null && roundMoney(spare) !== roundMoney(used)
      ? [pieceCostNotUsedNote(spare, used)]
      : [];

  const own = values.unitsPerBox as number | undefined;
  const { stored } = pack;
  const fromFamily = own === undefined && !stored ? await pack.family?.() : null;
  const n = Number(own ?? (stored ?? fromFamily)?.unitsPerBox ?? NaN);
  if (boxCell === undefined) {
    const as = question.read(pack.row, cost!, n, values, stored);
    if (fallback && as.open) {
      delete values.standardCost;
      return { refused: false, notes: [pieceCostLooksBoxedNote(cost!, n, as.price)] };
    }
    if (!as.box) return { refused: false, notes: unused(cost!) };
  }
  const cell = boxCell ?? String(cost);
  const refuse = (reason: string): CostPerBoxResult => {
    skip(reason);
    return { refused: true, notes: [] };
  };
  if (!Number.isFinite(n) || n < 1) return refuse(COST_PER_BOX_NEEDS_PACK);

  const piece = roundUnitCost(pieceCostFromSellingUnit(cell, n));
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
