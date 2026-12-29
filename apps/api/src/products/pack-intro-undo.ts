import { ConflictException } from "@nestjs/common";
import { MovementType, Prisma, type StockMovement } from "@prisma/client";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { BILL_VOID_SHORTFALL_NOTE, billReceiptNote } from "../inventory/bill-revert";
import { costDecimal, nextAverageCost, reverseAverageCost } from "../inventory/costing";
import { isReplayCorrection } from "../inventory/fold-ledger";
import type { LockedStock, StockMovementRow } from "../inventory/stock-movements";
import { scaleLotShape } from "./pack-intro";

/**
 * SA-1093 Rule 1: a stored ledger row counts in the units of its own day. Its factor is the product of N over every Boxes
 * answer written after that row. A Pieces answer, an import, and a pack written without the question give factor 1.
 */
export interface BoxIntro {
  at: Date;
  to: number;
}

type IntroTx = {
  auditLog: { findMany(args: Prisma.AuditLogFindManyArgs): Promise<unknown[]> };
};

/** One pack-introduction answer as written, whatever its reading ("box", "piece", ...); `to` is not checked here. */
export interface PackIntroRow {
  id: string;
  at: Date;
  reading: unknown;
  to: unknown;
}

/**
 * Every pack-introduction answer of a product, oldest first, every reading. The one read of the audit row: callers that
 * need only the Boxes answers go through `boxIntrosOf`. One query on `(entityType, entityId)`.
 */
export async function packIntrosOf(tx: IntroTx, productId: string): Promise<PackIntroRow[]> {
  const rows = (await tx.auditLog.findMany({
    where: {
      entityType: "Product",
      entityId: productId,
      action: AUDIT_ACTIONS.PRODUCT_PACK_INTRODUCED,
    },
    orderBy: { createdAt: "asc" },
    select: { id: true, createdAt: true, meta: true },
  })) as { id: string; createdAt: Date; meta: { reading?: unknown; to?: unknown } | null }[];
  return rows.map((r) => ({ id: r.id, at: r.createdAt, reading: r.meta?.reading, to: r.meta?.to }));
}

/** The Boxes answers among `packIntrosOf`'s rows. An unreadable `to` throws: it never falls back to 1. */
export function boxIntrosIn(rows: readonly PackIntroRow[]): BoxIntro[] {
  return rows
    .filter((r) => r.reading === "box")
    .map((r) => {
      const to = r.to;
      if (typeof to !== "number" || !Number.isInteger(to) || to <= 1) {
        throw new Error(`Pack introduction ${r.id} has no readable pack size`);
      }
      return { at: r.at, to };
    });
}

/**
 * The product's Boxes answers, oldest first. One query per product per undo, on `(entityType, entityId)`. The intro writes
 * its audit row in the same transaction, so this is its record. An unreadable `to` throws: it never falls back to 1.
 */
export async function boxIntrosOf(tx: IntroTx, productId: string): Promise<BoxIntro[]> {
  return boxIntrosIn(await packIntrosOf(tx, productId));
}

/** The answers written after a row, by insertion time. `effectiveAt` is never read: a backdated row was still counted in its own day. */
export const introsAfter = (intros: readonly BoxIntro[], rowCreatedAt: Date): BoxIntro[] =>
  intros.filter((i) => i.at > rowCreatedAt);

/**
 * SA-1093 A-4: the answers a sold line still has to cross. A stored snapshot above 1 says the line was written at that pack, so
 * it's past the answer that set it, and one equal to today's pack is past them all. A split with no snapshot says nothing, so
 * that line takes every answer since its date. A pack cleared and answered again at a line's own number reads as past it, which
 * adds too little, never too much.
 */
export function introsAfterLine(
  intros: readonly BoxIntro[],
  line: { createdAt: Date; unitsPerBox?: number | null },
  todaysPack: number | null | undefined,
): BoxIntro[] {
  const after = introsAfter(intros, line.createdAt);
  const snapshot = line.unitsPerBox ?? 1;
  if (snapshot <= 1) return after;
  if (snapshot === todaysPack) return [];
  return after.slice(after.map((i) => i.to).lastIndexOf(snapshot) + 1);
}

export const packFactor = (intros: readonly BoxIntro[]): number =>
  intros.reduce((f, i) => f * i.to, 1);

/**
 * W-2212 (amends SA-1093 Rule 3): whether a bill's revert may re-enter a product at its receipt's own pack. `receiptFactors`
 * are the factors of the product's live receipt rows, `lines` its lines on the bill. Allowed (`{ factor }`, 1 = nothing to
 * stamp) when every receipt row has the same factor and every line is plain (no pack, no unit label, no family split), so
 * the one factor can be stamped on the lines. `null` = refuse: mixed factors, or a line that already carries its own unit.
 */
export function revertPackOf(
  receiptFactors: readonly number[],
  lines: readonly {
    packSize?: number | null;
    unitLabel?: string | null;
    familyProductId?: string | null;
  }[],
): { factor: number } | null {
  const factor = receiptFactors[0] ?? 1;
  if (receiptFactors.some((f) => f !== factor)) return null;
  if (factor === 1) return { factor };
  const plain = lines.every((l) => (l.packSize ?? 1) <= 1 && !l.unitLabel && !l.familyProductId);
  return plain ? { factor } : null;
}

/**
 * SA-1093 Rule 3: 409 before any write, for what `revertPackOf` cannot stamp: a re-entry would receive the old unit's lines at
 * the old cost. A bill's way out is its void, which never refuses for this.
 */
export const receivedBeforePackError = (document: "bill" | "purchase-order") =>
  new ConflictException({
    code: API_ERROR_CODES.RECEIVED_BEFORE_PACK,
    document,
    message:
      document === "bill"
        ? "This bill was received before its units per box were set. To change it, void it and enter a new bill."
        : "This purchase order was received before its units per box were set. Save the edit without changing stock.",
  });

/**
 * SA-1093 Rule 4: the factor a return's cancel multiplies an inline item's quantity by, from the return's own restock row.
 * A return's rows are written in one transaction, so one row answers for the product. A restocked item with no row is
 * legacy, so older than every answer.
 */
export async function inlineRestockFactors(
  tx: IntroTx & {
    stockMovement: {
      findMany(args: Prisma.StockMovementFindManyArgs): Promise<unknown[]>;
    };
  },
  reference: string,
  productIds: readonly string[],
): Promise<Map<string, number>> {
  const ids = [...new Set(productIds)];
  const rows = (await tx.stockMovement.findMany({
    where: {
      reference,
      type: MovementType.RETURN,
      productId: { in: ids },
      quantity: { gt: 0 },
    },
    select: { productId: true, createdAt: true },
  })) as { productId: string; createdAt: Date }[];
  const factors = new Map<string, number>();
  for (const productId of ids) {
    const intros = await boxIntrosOf(tx, productId);
    const row = rows.find((r) => r.productId === productId);
    factors.set(productId, packFactor(row ? introsAfter(intros, row.createdAt) : intros));
  }
  return factors;
}

/** A lot's shape after these answers: each one's rounding in order, never a single division. */
export const convertedLotShape = (
  qty: Prisma.Decimal.Value,
  unitCost: Prisma.Decimal.Value | null,
  intros: readonly BoxIntro[],
) =>
  intros.reduce((s, i) => scaleLotShape(s.qty, s.unitCost, i.to), {
    qty: Number(qty),
    unitCost: Number(unitCost ?? 0),
  });

/** The lot's where: the shape it was written with, or the one the answers since gave it. A spent lot was never converted. */
export function lotShapeWhere(
  qty: Prisma.Decimal.Value,
  unitCost: Prisma.Decimal.Value | null,
  intros: readonly BoxIntro[] = [],
): Prisma.StockLotWhereInput {
  const original = { qty, ...(unitCost != null ? { unitCost } : {}) };
  if (intros.length === 0) return original;
  const scaled = convertedLotShape(qty, unitCost, intros);
  return {
    OR: [original, { qty: scaled.qty, ...(unitCost != null ? { unitCost: scaled.unitCost } : {}) }],
  };
}

/** One undone part, in today's pieces and today's cost. */
export interface TodaysPart {
  qty: Prisma.Decimal;
  unitCost: Prisma.Decimal | null;
}

/** A row's quantity and cost in today's terms: quantity x factor, cost / factor unrounded, so its whole value comes out. */
export const inTodaysPieces = (
  qty: Prisma.Decimal.Value,
  unitCost: Prisma.Decimal.Value | null,
  factor: number,
): TodaysPart => ({
  qty: new Prisma.Decimal(qty).mul(factor),
  unitCost: unitCost == null ? null : new Prisma.Decimal(unitCost).div(factor),
});

const LATE_COST_NOTE = "Goods dated earlier, added to today's average cost";
const isCostRow = (r: StockMovement) => r.type === "COST_BASIS" && !isReplayCorrection(r);
/** The cost row that closes a void, a put-back or a late receipt: no answer, and no cost set by hand. */
const closesCost = (r: StockMovement) =>
  r.notes === LATE_COST_NOTE || !!(r.reference && r.notes?.startsWith(BILL_VOID_SHORTFALL_NOTE));

/** W-3360: a receipt's cost in today's average. A row that set the average by itself moved every piece by one share. `rows`: oldest first. */
export function costToday(
  unitCost: Prisma.Decimal,
  since: Date,
  rows: readonly StockMovement[],
): Prisma.Decimal {
  let cost = unitCost;
  let before: Prisma.Decimal | null = null;
  for (const r of rows) {
    const after = r.avgCostAfter;
    if (after != null && r.createdAt > since && isCostRow(r) && !closesCost(r))
      cost = before?.gt(0) ? cost.mul(after).div(before) : after;
    before = after ?? before;
  }
  return cost;
}

type CostTx = Pick<Prisma.TransactionClient, "auditLog" | "stockMovement">;

/**
 * W-3520: a product's stock rows, oldest first, and `movedAt`: when a Boxes answer or a closing row last set its average, so
 * a replay leaves out what is dated before (a cost typed since stands). Null without a Boxes answer. Call it under the lock.
 */
export async function costHistoryOf(tx: CostTx, productId: string) {
  const answers = await packIntrosOf(tx, productId);
  const boxes = boxIntrosIn(answers);
  if (boxes.length === 0) return null;
  const orderBy = [{ createdAt: "asc" as const }, { id: "asc" as const }];
  const rows = await tx.stockMovement.findMany({ where: { productId }, orderBy });
  const costs = rows.filter(isCostRow);
  const last = [...costs].sort((a, b) => +a.effectiveAt - +b.effectiveAt).pop();
  const { reading, at } = answers[answers.length - 1];
  const moved = last && (closesCost(last) || (reading === "box" && last.createdAt <= at));
  return { boxes, rows, costs, movedAt: moved ? last.effectiveAt : new Date(0) };
}

/**
 * W-3520: whether a receipt's reversal needs its own closing cost row: it was put back once and came in at a cost its line
 * doesn't show, or a replay would leave the reversal out although the average holds the receipt.
 */
export function needsClosingRow(
  { costs, movedAt }: NonNullable<Awaited<ReturnType<typeof costHistoryOf>>>,
  r: { createdAt?: Date; effectiveAt: Date; unitCost: Prisma.Decimal | null },
  reference: string,
  lines: readonly { unitCost: Prisma.Decimal }[],
): boolean {
  if (!lines.some((l) => r.unitCost?.eq(l.unitCost))) return true;
  const at = r.createdAt as Date;
  const late = costs.some((c) => c.createdAt < at && c.effectiveAt > r.effectiveAt);
  const added = costs.some((c) => closesCost(c) && c.reference === reference && c.createdAt > at);
  return movedAt > r.effectiveAt && (!late || added);
}

/** W-3520: the cost per piece a put-back line went out at, while its cost and stamped size are untouched. */
export async function putBackCost(
  tx: CostTx,
  billNumber: string,
  productId: string,
  line: { unitCost: Prisma.Decimal; packSize: number | null },
): Promise<Prisma.Decimal | null> {
  const history = (line.packSize ?? 1) > 1 ? await costHistoryOf(tx, productId) : null;
  const receipt = history?.rows.find(
    (r) =>
      r.notes === billReceiptNote(billNumber) &&
      r.unitCost?.eq(line.unitCost) &&
      packFactor(introsAfter(history.boxes, r.createdAt)) === line.packSize,
  );
  return receipt ? costDecimal(costToday(line.unitCost, receipt.createdAt, history!.rows)) : null;
}

/** W-3520: a receipt's row, and when a replay would leave its cost out, the row that adds it to today's average. */
export async function withLateCost(
  tx: CostTx,
  lk: LockedStock | undefined,
  receipt: StockMovementRow &
    Record<"quantity" | "unitCost", Prisma.Decimal> & { effectiveAt: Date },
): Promise<StockMovementRow[]> {
  if (!lk?.averageCost || lk.costingMethod === "STANDARD") return [receipt];
  const history = await costHistoryOf(tx, lk.id);
  if (!history || history.movedAt <= receipt.effectiveAt) return [receipt];
  const { productId, performedById, reference, quantity, unitCost } = receipt;
  const avg = nextAverageCost(lk.currentStock, lk.averageCost, quantity, unitCost);
  const set = { type: MovementType.COST_BASIS, quantity: 0, unitCost: avg, average: { set: avg } };
  return [receipt, { ...set, productId, performedById, reference, notes: LATE_COST_NOTE }];
}

/** The average after taking these parts out of the locked stock. A null answer keeps the previous average. */
export function averageAfterUndo(
  stock: Prisma.Decimal,
  average: Prisma.Decimal,
  parts: readonly TodaysPart[],
): Prisma.Decimal {
  let running = stock;
  let avg = average;
  for (const part of parts) {
    if (part.unitCost != null) {
      avg = reverseAverageCost(running, avg, part.qty, part.unitCost) ?? avg;
    }
    running = running.sub(part.qty);
  }
  return avg;
}

/**
 * SA-1093 Rule 2: the rows a void adds after its unchanged pair rows when a Boxes answer came after the receipt: the
 * remainder, quantity only, and the average, as a cost row (none for STANDARD, or with no average). The intro's own two
 * row shapes, undoing it. `parts` opens with one entry per receipt, in order. The filing sums signed PURCHASE rows, so
 * the pair stays at the receipt's quantity and cost and the bill's filed quantity and value both net 0.
 */
export function packVoidClosingRows(
  locked: LockedStock,
  input: {
    productId: string;
    parts: readonly TodaysPart[];
    receipts: readonly { quantity: Prisma.Decimal.Value }[];
    reference: string;
    notes: string;
    performedById: string | null;
    effectiveAt: Date;
  },
): StockMovementRow[] {
  const { parts, receipts, ...row } = input;
  const remainder = receipts.reduce(
    (t, r, i) => t.add(parts[i].qty.sub(r.quantity)),
    new Prisma.Decimal(0),
  );
  const rows: StockMovementRow[] = [
    { ...row, type: MovementType.ADJUSTMENT, quantity: remainder.negated() },
  ];
  if (locked.costingMethod !== "STANDARD" && locked.averageCost != null) {
    const avg = averageAfterUndo(locked.currentStock, locked.averageCost, parts);
    rows.push({
      ...row,
      type: MovementType.COST_BASIS,
      quantity: 0,
      unitCost: avg,
      average: { set: avg },
    });
  }
  return rows;
}
