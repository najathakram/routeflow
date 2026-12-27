import { MovementType, Prisma } from "@prisma/client";
import { billLinePieceView, billLineUnit, round3 } from "@routeflow/pricing";
import type {
  PackAsk,
  PackAskRow,
  PackOutcome,
  PackReadings,
  PackReceivedUnit,
  PackUnit,
} from "@routeflow/types";
import { foldLedger, isReplayCorrection } from "../inventory/fold-ledger";
import { orderStockReference } from "../orders/order-stock";
import {
  packCostPin,
  packIntroChanges,
  type PackIntroLot,
  type PackIntroProduct,
} from "./pack-intro";

/** W-2213: one movement of a product with no units per box yet, in the unit it was entered in. */
export interface SourceRow {
  id?: string;
  type: string;
  quantity: number;
  unitCost: number | null;
  reference?: string | null;
  stockAfter?: number | null;
  costValue?: number | null;
  avgCostAfter?: number | null;
  effectiveAt?: Date;
  /** Its bill or order line states a unit, so it was booked in pieces. */
  stated?: boolean;
  /** The part of a sale that open lines with their own unit made (signed as `quantity`), already in pieces. */
  own?: number;
  /** The number a posted count set the stock to. */
  counted?: number;
}

/** The product's rows, oldest first, its live stock, the new box size and the price of a box after this save. */
export interface Sources {
  rows: SourceRow[];
  stock: number;
  n: number;
  boxPrice: number;
  /** The rows alone give the live stock and average, so the same rows in pieces give the new average. */
  foldable: boolean;
}

type Range = { min: number | null; max: number | null };
const COST_FIT = [0.25, 1.25] as const; // a cost is 25% to 125% of the price of what it bought
const PRICE_FIT = [0.75, 1.5] as const; // a sale is at 75% to 150% of the price of what it sold
const sum = (rows: readonly SourceRow[], of = (r: SourceRow) => r.quantity) =>
  rows.reduce((t, r) => t + of(r), 0);

/** The one unit this figure fits against the price of a box; null when both or neither fit. */
function fits(
  each: number | null | undefined,
  { boxPrice, n }: Sources,
  [low, high]: readonly [number, number],
): PackUnit | null {
  if (!each || each <= 0 || boxPrice <= 0) return null;
  const piece = each * n <= high * boxPrice;
  return piece === each >= low * boxPrice ? null : piece ? "piece" : "box";
}

const sideOf = (r: SourceRow): "received" | "sold" | "hand" =>
  r.type === MovementType.PURCHASE
    ? "received"
    : r.type === MovementType.SALE || r.type === MovementType.RETURN
      ? "sold"
      : "hand";

/** Where the shortest run at the end of `rows` that adds up to `moved` begins, or -1. */
function since(rows: readonly SourceRow[], moved: number): number {
  let run = 0;
  for (let i = rows.length; i >= 0; i -= 1) {
    if (round3(run - moved) === 0) return i;
    if (i > 0) run += rows[i - 1].quantity;
  }
  return -1;
}

function scale(src: Sources, read: PackReadings) {
  const by = (unit: PackReceivedUnit | null | undefined) => (unit === "box" ? src.n : 1);
  const factorOf = (r: SourceRow) => {
    if (r.stated) return 1;
    if (r.type === MovementType.COST_BASIS) return by(read.cost ?? read.received);
    const side = sideOf(r);
    return by(
      side === "received" && read.received === "each"
        ? fits(r.unitCost, src, COST_FIT)
        : read[side],
    );
  };
  return {
    by,
    factorOf,
    pieces: (r: SourceRow) => (r.quantity - (r.own ?? 0)) * factorOf(r) + (r.own ?? 0),
    /** A difference no row explains: missing goods went out, extra goods came in by hand. */
    unexplained: (gap: number) => gap * by(gap < 0 ? read.sold : read.hand),
  };
}

const AS_IS: PackReadings = { received: "piece", sold: "piece", hand: "piece" };

/** The whole product in pieces: every row in the unit its answer gives, from the last count on. */
export function inPieces(src: Sources, read: PackReadings) {
  const { rows } = src;
  const { by, factorOf, pieces, unexplained } = scale(src, read);
  const last = rows.findLastIndex((r) => r.counted != null);
  const count = rows[last];
  // A count posts counted - expected, so goods that moved between counting and posting stay on top of its number.
  const from = count
    ? since(rows.slice(0, last), round3((count.stockAfter ?? 0) - count.counted!))
    : 0;
  const after = rows.slice(last + 1);
  const later = [...(from < 0 || !count ? [] : rows.slice(from, last)), ...after];
  const counted = count?.counted ?? 0;
  const gap = round3(src.stock - counted - sum(later));
  const stock = round3(counted * by(read.hand) + sum(later, pieces) + unexplained(gap));

  let average: number | null = null;
  if (src.foldable) {
    const before = sum(rows.slice(0, Math.max(last, 0)), pieces);
    const folded = rows
      .map((r) => {
        const f = factorOf(r);
        const quantity = r === count ? stock - sum(after, pieces) - before : pieces(r);
        const keepsCost = r.type === MovementType.ADJUSTMENT && r.unitCost === 0;
        return {
          ...r,
          reference: r.reference ?? null,
          quantity: round3(quantity),
          unitCost: r.unitCost == null || keepsCost ? null : r.unitCost / f,
          avgCostAfter: r.avgCostAfter == null ? null : r.avgCostAfter / f,
        };
      })
      .sort((a, b) => Number(a.effectiveAt ?? 0) - Number(b.effectiveAt ?? 0));
    average = foldLedger(folded, { isStandard: false, averageCost: null }).avg?.toNumber() ?? null;
  }
  const boxRows = rows
    .filter((r) => r.type === MovementType.PURCHASE && factorOf(r) > 1)
    .map((r) => r.id!);
  return { stock, average, gap, boxRows: read.hand === "box" ? [...boxRows, "hand"] : boxRows };
}

/** An open count's line in the new pieces; it still posts counted - expected. */
export function carryCount(
  src: Sources,
  read: PackReadings,
  line: { counted: number; expected: number },
) {
  const { by, pieces, unexplained } = scale(src, read);
  const moved = round3(src.stock - line.expected);
  const at = since(src.rows, moved);
  const movedPieces = at < 0 ? unexplained(moved) : sum(src.rows.slice(at), pieces);
  return {
    counted: round3(line.counted * by(read.hand)),
    expected: round3(inPieces(src, read).stock - movedPieces),
  };
}

/** The factor of a lot: its receipt's or count's own, else what its cost or the came-in answer says. */
function lotFactor(src: Sources, read: PackReadings, lot: PackIntroLot): number {
  const [quantity, unitCost] = [Number(lot.qty), Number(lot.unitCost)];
  const row = src.rows.find(
    (r) =>
      r.reference === lot.reference &&
      r.quantity === quantity &&
      (r.type !== MovementType.PURCHASE || r.unitCost === unitCost),
  );
  return scale(src, read).factorOf(row ?? { type: MovementType.PURCHASE, quantity, unitCost });
}

/** The units the costs of the bills with no stated unit fit. */
const billUnits = (src: Sources) =>
  new Set(
    src.rows
      .filter((r) => sideOf(r) === "received" && !r.stated && r.quantity > 0)
      .map((r) => fits(r.unitCost, src, COST_FIT)),
  );

export type Evidence = {
  sale?: Range;
  cost?: number | null;
  priceTyped?: boolean;
  /** An open count of the product: its number, and the stock when it was counted. */
  open?: { counted: number; expected: number; adds?: boolean };
};
type Suggestion = { [K in keyof PackReadings]-?: PackReadings[K] | null };

/** The answers the prices prove. Nothing is filled in while the price itself may be for one piece. */
export function suggest(src: Sources, { sale, cost, priceTyped, open }: Evidence): Suggestion {
  const { rows } = src;
  const kinds = billUnits(src);
  const received = kinds.has(null) ? null : kinds.size > 1 ? "each" : ([...kinds][0] ?? null);
  const low = fits(sale?.min, src, PRICE_FIT);
  const sold = low === fits(sale?.max, src, PRICE_FIT) ? low : null;
  const priceIsForABox =
    priceTyped ||
    sold === "piece" ||
    rows.some(
      (r) =>
        sideOf(r) === "received" && r.quantity > 0 && fits(r.unitCost, src, COST_FIT) === "piece",
    );
  if (!priceIsForABox) return { received: null, sold: null, hand: null, cost: null };

  let hand = received === sold ? sold : null;
  const last = rows.findLastIndex((r) => r.counted != null);
  const counted = open?.counted ?? rows[last]?.counted;
  // Nothing unstated came in: the bills are in pieces whatever the answer.
  const came = received ?? (kinds.size === 0 ? "piece" : null);
  if (counted != null && !open?.adds && came && sold) {
    const read: PackReadings = { received: came, sold, hand: "piece" };
    const before = open ? open.expected : rows[last].stockAfter! - rows[last].quantity;
    const at = open ? src : { ...src, foldable: false, rows: rows.slice(0, last), stock: before };
    const { expected } = carryCount(at, read, { counted, expected: before });
    if (expected > 0) {
      const off = (pieces: number) => Math.abs(pieces - expected);
      hand = off(counted) <= off(counted * src.n) ? "piece" : "box";
    }
  }
  return { received, sold, hand, cost: fits(cost, src, COST_FIT) };
}

const COUNT_NOTE = /\bmode=REPLACE counted=(-?[\d.]+)\)?$/;
const decimal = (v: Prisma.Decimal | null) => (v == null ? null : Number(v));

/** Reads the product's rows under the stock lock. `own`: the pieces of open lines in their own unit, by order. */
export async function readSources(
  tx: Prisma.TransactionClient,
  product: { id: string; averageCost: unknown; costingMethod: string },
  own: ReadonlyMap<string, number>,
  rest: Omit<Sources, "rows" | "foldable">,
): Promise<Sources> {
  const moves = await tx.stockMovement.findMany({
    where: { productId: product.id },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const refs = moves.flatMap((m) => (m.type === "PURCHASE" && m.reference ? [m.reference] : []));
  const number = { in: [...new Set(refs)] };
  const line = { unitCost: true, packSize: true, unitLabel: true } as const;
  const [bills, orders] = await Promise.all([
    tx.vendorBillItem.findMany({
      where: { productId: product.id, vendorBill: { billNumber: number } },
      select: { ...line, qty: true, vendorBill: { select: { billNumber: true } } },
    }),
    tx.purchaseOrderItem.findMany({
      where: { productId: product.id, po: { poNumber: number } },
      select: { ...line, qtyOrdered: true, po: { select: { poNumber: true } } },
    }),
  ]);
  const lines = [
    ...bills.map((l) => ({
      ref: l.vendorBill.billNumber,
      stated: billLineUnit(l).kind !== "unstated",
      ...billLinePieceView({ ...l, qty: Number(l.qty), unitCost: Number(l.unitCost) }),
    })),
    // A purchase order keeps its quantity and cost per piece already.
    ...orders.map((l) => ({
      ref: l.po.poNumber,
      stated: billLineUnit(l).kind !== "unstated",
      pieces: Number(l.qtyOrdered),
      pieceCost: Number(l.unitCost),
    })),
  ];
  const isStated = (ref: string | null, qty: number, cost: number | null) => {
    const document = lines.filter((l) => l.ref === ref);
    const same = document.filter((l) => l.pieceCost === cost);
    return (
      (document.length > 0 && document.every((l) => l.stated)) ||
      same.some((l) => l.stated && l.pieces === Math.abs(qty)) ||
      (same.length > 0 && same.every((l) => l.stated))
    );
  };

  const ownLeft = new Map(
    [...own].flatMap(([id, q]) => [[id, q] as const, [orderStockReference(id), q] as const]),
  );
  const rows = moves.map((m): SourceRow => {
    const quantity = Number(m.quantity);
    const stockAfter = decimal(m.stockAfter);
    const noted = m.type === "ADJUSTMENT" && stockAfter != null ? (m.notes ?? "") : "";
    const counted =
      noted === "Zoho stock sync" ? stockAfter : (COUNT_NOTE.exec(noted)?.[1] ?? null);
    const left = m.type === "SALE" && quantity < 0 ? (ownLeft.get(m.reference ?? "") ?? 0) : 0;
    const taken = Math.min(left, -quantity);
    if (left > 0) ownLeft.set(m.reference!, left - taken);
    return {
      ...m,
      quantity,
      unitCost: decimal(m.unitCost),
      stockAfter,
      costValue: decimal(m.costValue),
      avgCostAfter: decimal(m.avgCostAfter),
      stated: m.type === "PURCHASE" && isStated(m.reference, quantity, decimal(m.unitCost)),
      ...(left > 0 ? { own: -taken } : {}),
      ...(counted != null ? { counted: Number(counted) } : {}),
    };
  });
  const src = { ...rest, rows, foldable: true };
  const average = product.averageCost == null ? null : Number(product.averageCost);
  src.foldable =
    product.costingMethod !== "STANDARD" &&
    round3(sum(rows)) === src.stock &&
    inPieces(src, AS_IS).average === average;
  return src;
}

/** One answer for everything: the stock as one figure, bar the pieces of open lines in their own unit. */
export function wholeStock(
  own: ReadonlyMap<string, number>,
  rest: Omit<Sources, "rows" | "foldable">,
) {
  const pieces = -[...own.values()].reduce((t, q) => t + q, 0);
  const rows = pieces
    ? [{ type: MovementType.SALE, quantity: 0, unitCost: null, own: pieces }]
    : [];
  return { ...rest, rows, foldable: false };
}

export interface PackAskInput extends Omit<Evidence, "cost"> {
  held: PackIntroProduct & { costingMethod: string };
  /** The product was asked before: one answer for the whole stock. */
  answered: boolean;
  seesCost: boolean;
}

const costColumn = (held: { costingMethod: string }) =>
  held.costingMethod === "STANDARD" ? "standardCost" : "averageCost";

/** What one set of answers makes of the product: the one function behind the figure shown and the figure saved. */
export function convertPack(src: Sources, held: PackAskInput["held"], read: PackReadings) {
  const { stock, average, boxRows } = inPieces(src, read);
  const came: PackUnit = read.received === "box" ? "box" : "piece";
  const changes = packIntroChanges(held, src.n, read.sold, {
    stock,
    average,
    cost: came,
    lotFactor: (lot) => lotFactor(src, read, lot),
  });
  const pin = src.foldable ? null : packCostPin(held, src.n, came, read.cost);
  const column = costColumn(held);
  return {
    changes,
    pin,
    boxRows,
    /** The cost answer itself changes the cost, which takes the right to see cost. */
    movesCost:
      pin !== null ||
      (!!read.cost && average !== inPieces(src, { ...read, cost: undefined }).average),
    stock,
    cost: pin ?? changes?.product[column] ?? Number(held[column] ?? 0),
  };
}

/** The question: a line per source with something no document states, and what every combination of answers saves. */
export function packAsk(src: Sources, input: PackAskInput): PackAsk {
  const { held, answered, seesCost, sale, open } = input;
  const cost = Number(held[costColumn(held)] ?? 0);
  const proven = suggest(src, { ...input, cost });
  const unstated = (side: string) =>
    src.rows.filter((r) => sideOf(r) === side && !r.stated && r.type !== MovementType.COST_BASIS);
  const row = (side: "received" | "sold" | "hand", qty: number, range?: Range | false) => ({
    side,
    qty: round3(qty),
    ...(range && range.min && range.min === range.max ? { each: range.min } : {}),
    suggested: proven[side],
  });
  const { gap } = inPieces(src, AS_IS);
  const received = unstated("received");
  const costs = received.map((r) => r.unitCost ?? 0);
  const went = sum(unstated("sold"), (r) => (r.own ?? 0) - r.quantity);
  const count = open?.counted ?? src.rows.findLast((r) => r.counted != null)?.counted;
  const rows: PackAskRow[] = [
    row(
      "received",
      sum(received),
      seesCost && { min: Math.min(...costs), max: Math.max(...costs) },
    ),
    row("sold", went + Math.max(-gap, 0), sale),
    row("hand", count ?? sum(unstated("hand")) + Math.max(gap, 0)),
  ].filter((r) => !answered && (r.qty !== 0 || (r.side === "hand" && count != null)));
  if (rows.length === 0) rows.push({ side: "all", qty: src.stock, suggested: null });
  const asksCost =
    !src.foldable ||
    src.rows.some(
      (r) => r.type === MovementType.COST_BASIS && !isReplayCorrection({ reference: null, ...r }),
    );
  // With nothing in stock the one answer is about the cost already.
  if (seesCost && cost > 0 && asksCost && !(rows[0].side === "all" && src.stock === 0)) {
    rows.push({ side: "cost", qty: 1, each: cost, suggested: proven.cost });
  }

  const units: PackUnit[] = ["piece", "box"];
  const given = (side: PackAskRow["side"]) => (rows.some((r) => r.side === side) ? units : [null]);
  const kinds = billUnits(src);
  const mixed = rows[0].side === "received" && kinds.size === 2 && !kinds.has(null);
  const outcomes: PackOutcome[] = [];
  for (const came of mixed ? [...units, "each" as const] : given("received"))
    for (const sold of given("sold"))
      for (const hand of rows[0].side === "all" ? units : given("hand"))
        for (const costUnit of given("cost")) {
          // A side with nothing to ask follows the others, so the one answer given stands for all.
          const rest = hand ?? sold ?? (came === "box" ? "box" : "piece");
          const read: PackReadings = {
            received: came ?? rest,
            sold: sold ?? rest,
            hand: hand ?? rest,
            ...(costUnit ? { cost: costUnit } : {}),
          };
          const { stock, cost: average } = convertPack(src, held, read);
          outcomes.push({ ...read, stock, ...(seesCost && average > 0 ? { average } : {}) });
        }
  return { rows, boxPrice: src.boxPrice, outcomes };
}
