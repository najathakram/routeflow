import { ConflictException } from "@nestjs/common";
import { MovementType, Prisma } from "@prisma/client";
import { toPieces, type StockLineUnits } from "@routeflow/pricing";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { chunks } from "../common/id-chunks";
import { reverseAverageCost } from "../inventory/costing";
import type { LockedStock, StockMovementRow } from "../inventory/stock-movements";
import { scaleLotShape } from "./pack-intro";

/**
 * SA-1093 Rule 1: a stored ledger row counts in the units of its own day. Its factor is the product of N over every Boxes
 * answer written after that row. A Pieces answer, an import, and a pack written without the question give factor 1.
 */
export interface BoxIntro {
  at: Date;
  to: number;
  /** W-3360: `PackIntroRow.costFactor`. */
  costFactor: number;
}

export type IntroTx = {
  auditLog: { findMany(args: Prisma.AuditLogFindManyArgs): Promise<unknown[]> };
};

/** One pack-introduction answer as written, whatever its reading ("box", "piece", ...); `to` is not checked here. */
export interface PackIntroRow {
  id: string;
  at: Date;
  reading: unknown;
  to: unknown;
  /** W-3321: how many times smaller the answer made the cost (1 = it stayed). */
  costFactor: number;
}

type IntroMeta = Partial<Record<"reading" | "to" | "costAnswer", unknown>> | null;

/** The cost followed its own answer when one was given, else the stock's (`packCostPin`). */
const introRow = (r: { id: string; createdAt: Date; meta: IntroMeta }): PackIntroRow => ({
  id: r.id,
  at: r.createdAt,
  reading: r.meta?.reading,
  to: r.meta?.to,
  costFactor: (r.meta?.costAnswer ?? r.meta?.reading) === "box" ? Number(r.meta?.to) : 1,
});

/** `packIntrosOf` for many products in one read per batch; a product with no answer has no key. */
export async function packIntrosByProduct(
  tx: IntroTx,
  productIds: readonly string[],
): Promise<Map<string, PackIntroRow[]>> {
  const out = new Map<string, PackIntroRow[]>();
  for (const ids of chunks([...new Set(productIds)])) {
    const rows = (await tx.auditLog.findMany({
      where: {
        entityType: "Product",
        entityId: { in: ids },
        action: AUDIT_ACTIONS.PRODUCT_PACK_INTRODUCED,
      },
      orderBy: { createdAt: "asc" },
      select: { id: true, entityId: true, createdAt: true, meta: true },
    })) as { id: string; entityId: string; createdAt: Date; meta: IntroMeta }[];
    for (const r of rows) out.set(r.entityId, [...(out.get(r.entityId) ?? []), introRow(r)]);
  }
  return out;
}

/**
 * Every pack-introduction answer of a product, oldest first, every reading. The one read of the audit row: callers that
 * need only the Boxes answers go through `boxIntrosOf`. One query on `(entityType, entityId)`.
 */
export async function packIntrosOf(tx: IntroTx, productId: string): Promise<PackIntroRow[]> {
  return (await packIntrosByProduct(tx, [productId])).get(productId) ?? [];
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
      return { at: r.at, to, costFactor: r.costFactor };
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

/** A line that says nothing of its own unit: no split and no unit label. */
export const isPlainLine = (l: StockLineUnits): boolean =>
  l.boxes == null &&
  l.pieces == null &&
  !(typeof l.unitLabel === "string" && l.unitLabel.trim() !== "");

/**
 * W-3357: how many pieces one of a plain line's units is, going by its product's first pack answer, when the line is older
 * than that: N after Boxes, 1 after Pieces. Undefined = not such a line. An invoice save fills in the pack it bills at
 * (`order-backsync-lines.ts`), so that answer's own size on the line says nothing.
 */
export function sizeBeforeFirstPack(
  answers: readonly PackIntroRow[] | undefined,
  line: StockLineUnits & { createdAt?: Date | null },
): number | undefined {
  const first = answers?.[0];
  if (!first || !line.createdAt || line.createdAt >= first.at || !isPlainLine(line))
    return undefined;
  const own = Number(line.unitsPerBox ?? 1);
  if (own > 1 && own !== first.to) return undefined;
  return packFactor(boxIntrosIn(answers ?? []));
}

/** The notes of the cost rows an answer writes itself, a moment before its own record: already in the new unit. */
export const introCostNotes = (to: unknown) => [
  `Units per box set to ${to}`,
  `Cost per box entered at pack of ${to}`,
];

export type SoldLine = StockLineUnits & { createdAt: Date; unitsPerBox?: number | null };

/**
 * W-3321: what one piece of a sold line cost on its own day, in pieces of today's cost. A line with its own split or unit
 * label is in pieces already, so only the cost cuts after it count. Any other line's units grew with the Boxes answers.
 */
export function lineCostFactor(
  answers: readonly PackIntroRow[] | undefined,
  line: SoldLine,
  todaysPack: number | null | undefined,
): number {
  const boxes = boxIntrosIn(answers ?? []);
  if (!isPlainLine(line) && (line.unitsPerBox ?? 1) > 1)
    return costFactor((answers ?? []).filter((a) => a.at > line.createdAt));
  return packFactor(introsAfterLine(boxes, line, todaysPack));
}

/** W-3321: a sold line's count in today's pieces, for its cost. No stored size: as stored, never by today's. */
export const soldPieces = (
  line: SoldLine & { qty: unknown },
  answers: readonly PackIntroRow[] | undefined,
  todaysPack: number | null | undefined,
): number => toPieces(line, line.qty, 1) * lineCostFactor(answers, line, todaysPack);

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

/** W-3360: how many times smaller these answers made the cost: not at all when it was typed for a piece. */
export const costFactor = (intros: readonly { costFactor: number }[]): number =>
  intros.reduce((f, i) => f * i.costFactor, 1);

/** A row's quantity and cost in today's terms, the cost unrounded, so its whole value comes out. */
export const inTodaysPieces = (
  qty: Prisma.Decimal.Value,
  unitCost: Prisma.Decimal.Value | null,
  intros: readonly BoxIntro[],
): TodaysPart => ({
  qty: new Prisma.Decimal(qty).mul(packFactor(intros)),
  unitCost: unitCost == null ? null : new Prisma.Decimal(unitCost).div(costFactor(intros)),
});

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
