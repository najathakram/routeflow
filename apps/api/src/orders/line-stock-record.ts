import { afterCommit } from "../prisma/prisma.service";
import type { StockLineUnits } from "@routeflow/pricing";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";

/** W-3345: `pieces` that left the shelf for a line (below 0: came back). `fresh`: none of its goods were out before. */
export interface LineMove {
  id: string;
  pieces: number;
  fresh?: boolean;
  /** The product's pack today, 1 = none; stored when the line's first goods leave, and then it stays. */
  pack?: number | null;
}

/** `StockMovement.reference` of an order's SALE rows. */
export const orderStockReference = (orderId: string) => `ORDER:${orderId}`;

/** The pack goods leave in: the line's own, else the product's, else 1 for none. */
export const packToday = (own: unknown, live: unknown): number => Number(own ?? live) || 1;

/**
 * W-3345: writes `outPieces` and `packAtSale` in the transaction of the SALE rows. Called only by order-stock.ts.
 * Nothing reads them yet. An empty `outPieces` (sold before the release) stays empty, unless nothing of the line can be out.
 */
export async function recordLineMoves(db: any, moves: LineMove[]): Promise<void> {
  const all = moves.filter((m) => m.fresh || m.pieces !== 0);
  if (all.length === 0) return;
  await db.$executeRaw`
    UPDATE "OrderItem" i
    SET "packAtSale" = CASE WHEN v.pieces > 0 AND COALESCE(i."outPieces", 0) = 0 AND i."packAtSale" IS NULL
          THEN v.pack ELSE i."packAtSale" END,
        "outPieces" = COALESCE(i."outPieces", 0) + v.pieces
    FROM unnest(
      ${all.map((m) => m.id)}::text[],
      ${all.map((m) => String(m.pieces))}::numeric[],
      ${all.map((m) => m.pack ?? null)}::int[],
      ${all.map((m) => !!m.fresh)}::boolean[]
    ) AS v(id, pieces, pack, fresh)
    WHERE i.id = v.id AND (i."outPieces" IS NOT NULL OR (v.fresh AND i."deliveredQty" = 0))`;
  await emptyIfAnswered(
    db,
    all.filter((m) => m.pack === 1 && m.pieces > 0).map((m) => m.id),
  );
}

/** Both figures of a line, by its id. Empty = not known. */
export type LineFigures = Map<string, { outPieces: number | null; packAtSale: number | null }>;

/** W-3345: stores figures worked out by line-stock-proof.ts, under the order's lock and before the save moves anything. */
export async function writeLineFigures(db: any, figures: LineFigures): Promise<void> {
  if (figures.size === 0) return;
  const all = [...figures.values()];
  await db.$executeRaw`
    UPDATE "OrderItem" i
    SET "outPieces" = v.pieces, "packAtSale" = v.pack
    FROM unnest(
      ${[...figures.keys()]}::text[],
      ${all.map((f) => f.outPieces?.toString() ?? null)}::numeric[],
      ${all.map((f) => f.packAtSale)}::int[]
    ) AS v(id, pieces, pack)
    WHERE i.id = v.id`;
}

type SavedLine = StockLineUnits & {
  id?: string;
  productId: string | null;
  qty: unknown;
  deliveredQty?: unknown;
  status?: string;
  outPieces?: unknown;
  packAtSale?: number | null;
};
/** One save as the stock settle saw it, for the comparison with the new rule (line-stock-compare.ts). */
export interface StockSave {
  tenantId?: string | null;
  order: { id: string; status: string };
  held: SavedLine[];
  final: SavedLine[];
  /** Pieces that left the shelf per product, by today's rule. */
  moved: ReadonlyMap<string, number>;
  event: string;
  recreated: boolean;
  /** A delivered count restated in the same save: an answer the rule isn't told. */
  answered: boolean;
  kept?: ReadonlySet<unknown>;
  reopened: boolean;
}
/** By the save's queue: its lines of which a person answered that the customer keeps the goods. */
export const goodsKept = new WeakMap<object, ReadonlySet<unknown>>();
export function markGoodsKept(lineIds: Iterable<unknown>): void {
  const save = afterCommit.getStore();
  if (save) goodsKept.set(save, new Set(lineIds));
}
/** Set by the comparison once the API is up; it only queues for after the commit, so a save never waits for it. */
export const stockSaves: { note?: (save: StockSave) => void } = {};

/**
 * Goods that leave as singles after a "Boxes" answer whose pack was cleared again, on a line older than that answer: with
 * size 1 the next save would count the answer once more, so both figures stay empty.
 */
async function emptyIfAnswered(db: any, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await db.$executeRaw`
    UPDATE "OrderItem" i
    SET "outPieces" = NULL, "packAtSale" = NULL
    WHERE i.id = ANY(${ids}::text[]) AND i."packAtSale" = 1 AND EXISTS (
      SELECT 1 FROM "AuditLog" a
      WHERE a."entityType" = 'Product' AND a."entityId" = i."productId"
        AND a.action = ${AUDIT_ACTIONS.PRODUCT_PACK_INTRODUCED}
        AND a.meta->>'reading' = 'box' AND a."createdAt" > i."createdAt")`;
}
