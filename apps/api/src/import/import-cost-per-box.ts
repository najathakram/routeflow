import { BadRequestException } from "@nestjs/common";
import type {
  ImportCostIsPer,
  ImportCostQuestion,
  ImportCostRowAnswers,
  ImportNote,
} from "@routeflow/types";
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
import { costAbovePiecePrice } from "../products/pack-intro-cost-check";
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
  /** W-3297: the cost question speaks for this row's Cost, so no warning asks if it is a box cost. */
  asked?: boolean;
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
  piece: "piece",
};

/** The `costRows` form field, `{"<row>": "box" | "piece"}`; blank = none. */
export function parseCostRows(raw: string | undefined): ImportCostRowAnswers | undefined {
  if (!raw?.trim()) return undefined;
  let rows: unknown;
  try {
    rows = JSON.parse(raw);
  } catch {
    rows = null;
  }
  const ok =
    typeof rows === "object" &&
    rows !== null &&
    !Array.isArray(rows) &&
    Object.entries(rows).every(([k, v]) => /^\d+$/.test(k) && (v === "box" || v === "piece"));
  if (!ok) {
    throw new BadRequestException({
      code: API_ERROR_CODES.IMPORT_COST_ROWS_INVALID,
      message: 'costRows must be { "<row>": "box" or "piece" } as JSON',
    });
  }
  return rows as ImportCostRowAnswers;
}

/** A row's Cost as the question saw it. */
type SeenCost = ImportCostQuestion["example"] & {
  row: number;
  per: "box" | "piece";
  /** How the answer for the file reads it, before the row's own choice. */
  file: "box" | "piece";
  doubtful: boolean;
  /** Answered "for a box", but `turns` is false: only its own row's answer turns it. */
  kept: boolean;
  /** A stored cost says the figure is for one piece. */
  clash: boolean;
};

/**
 * W-3297: one run's question about the Cost column. It judges the cell, not whether the product changes, so a file that
 * repeats a wrong stored cost still asks. The answer only decides whether `applyBoxCost` reads the cell as a box cost.
 */
export class CostQuestion {
  private readonly seen: SeenCost[] = [];

  constructor(
    private readonly opts: {
      costIsPer?: ImportCostIsPer;
      costRows?: ImportCostRowAnswers;
      dryRun?: boolean;
    } = {},
  ) {}

  /**
   * Notes a boxed row's Cost, and says how it is read: the row's own answer, else the one for the file. `asked`: a
   * preview lists the row under the question, or the person answered it. An unanswered import still warns.
   */
  read(row: number, cost: number, pack: number, price: number, stored?: Row) {
    if (!(pack > 1) || !(cost > 0)) return { box: false, asked: false };
    const { costIsPer: all, costRows, dryRun } = this.opts;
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
    // stored costs the figure agrees with as written; one that fits the stored price proves it is for a piece
    const agree = [stored?.standardCost, stored?.averageCost]
      .map(Number)
      .filter((c) => c > 0 && !nearerBox(cost, pack, c * pack));
    const proof = agree.some((c) => !nearerBox(c, pack, Number(stored?.pricePerUnit) || price));
    const turns = !proof && nearerBox(cost, pack, price);
    const kept = all === "box" && !turns;
    const file = all === "box" && !kept ? "box" : "piece";
    const own = costRows?.[row];
    const per = own ?? file;
    const clash = agree.length > 0;
    this.seen.push({ row, cost, pack, price, per, file, doubtful, kept, turns, clash });
    return { box: per === "box", asked: doubtful && !!(dryRun || own || (all && !kept)) };
  }

  /** The result's `costQuestion`, or nothing. A row the import leaves out isn't counted. */
  result(plans: readonly { row: number; label: string; action: string }[]): {
    costQuestion?: ImportCostQuestion;
  } {
    const { costIsPer: answer, costRows } = this.opts;
    const names = new Map(plans.filter((p) => p.action !== "skip").map((p) => [p.row, p.label]));
    const boxed = this.seen.filter((r) => names.has(r.row));
    const doubtful = boxed.filter((r) => r.doubtful);
    const first = doubtful.find((r) => r.turns) ?? doubtful[0] ?? (answer && boxed[0]);
    if (!first) return {};
    return {
      costQuestion: {
        ...(answer ? { answer } : {}),
        doubtful: doubtful.length,
        boxed: boxed.length,
        example: { cost: first.cost, pack: first.pack, price: first.price, turns: first.turns },
        // judged on the answer for the file, so choosing one product moves no row
        rows: boxed
          .map((r) => ({ r, ...judge(r) }))
          .sort((a, b) => Number(b.check) - Number(a.check) || b.off - a.off || a.r.row - b.r.row)
          .map(({ r, check }) => ({
            row: r.row,
            name: names.get(r.row)!,
            per: r.per,
            piece: savedPiece(r),
            box: r.per === "box" ? r.cost : roundMoney(costPerSellingUnit(r.cost, r.pack)),
            doubtful: r.doubtful,
            different: !!answer && !costRows?.[r.row] && check,
            ...(costRows?.[r.row] ? { chosen: true } : {}),
          })),
      },
    };
  }
}

/**
 * Its box reading is nearer the price of one piece than the figure as written. No price: nothing says so. A box of 2 or
 * 3: a box cost and the cost of a piece sold at a loss can be the same figure, so only the row's own answer divides it.
 */
const nearerBox = (cost: number, pack: number, price: number) =>
  pack > 3 && price > 0 && cost > (price / pack) * Math.sqrt(pack);

/** The one division: the figure a box cost is saved as. */
const boxToPiece = (cell: string, pack: number) =>
  roundUnitCost(pieceCostFromSellingUnit(cell, pack));
const savedPiece = (r: SeenCost, per = r.per) =>
  per === "box" ? boxToPiece(String(r.cost), r.pack) : roundUnitCost(r.cost);

/**
 * How many times the cost the file's answer saves is off the price of one piece, and whether to check it: too high is
 * the import's own warning, `kept` is a figure the answer didn't turn.
 */
function judge(r: SeenCost): { off: number; check: boolean } {
  const price = r.price / r.pack;
  if (!(price > 0)) return { off: 0, check: r.kept };
  const cost = savedPiece(r, r.file);
  const high = costAbovePiecePrice({ pricePerUnit: r.price, averageCost: cost }, r.pack);
  // turned, but a stored cost says one piece, or the box cost is under 40% of the price
  const unsure = r.file === "box" && (r.clash || cost < price * 0.4);
  const other = r.kept || unsure || (r.file === "piece" && r.doubtful);
  return { off: Math.max(cost / price, price / cost), check: high || other };
}

/**
 * Turns the row's `costPerBox` cell, or a Cost the person said is per box, into `standardCost` (per piece), in
 * `values`, before any write door reads them.
 * `n` is the pack the row leaves with: its own Units Per Box cell, else the stored pack (update), else the family's
 * (variant create). No pack, 0 or below 1: the row is refused, never divided and never stored as the box figure.
 * `pieceCost` is a fallback, read only when the row has neither of the others. It names its unit, so the question and its
 * answer never touch it. A figure above the selling price of one piece, or far from the stored cost, isn't saved: both
 * units can fit the price of a small pack (master never read the column).
 */
export async function applyBoxCost(
  values: Row,
  pack: PackSource,
  skip: (reason: string) => void,
  question: CostQuestion,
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
  const read =
    boxCell === undefined
      ? question.read(pack.row, cost!, n, price, stored)
      : { box: true, asked: false };
  const { asked } = read;
  if (!read.box) return { refused: false, notes: unused(cost!), asked };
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
  return { refused: false, notes, cell, asked };
}
