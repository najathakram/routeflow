/**
 * W-2853: goods a stop left undelivered are back in stock already (`OrderItem.releasedQty`, orders/stop-release.ts). A
 * return that names them is accepted, never refused: the part that is back already adds no stock and makes no credit, and the
 * answer says so. Only what is beyond it is a real return.
 *
 * Which pieces come first is read from who sends it. The driver's screen (POST /returns as a DRIVER) lists only what its own
 * stop left undelivered, so its count is those pieces first. Everyone else counts what the customer gave back, so for them
 * the already-back pieces are the last ones: only what the delivered goods can't cover.
 *
 * Goods sent back as damaged can't be sold, so the already-back part of them comes out of stock again (`writeOffDamaged`).
 */
import { AdjustmentReason, MovementType } from "@prisma/client";
import { toPieces } from "@routeflow/pricing";
import { lockProductsForStock } from "../common/product-locks";
import {
  NOT_DELIVERED_DAMAGED_NOTE,
  SALE_OUT_AGAIN_NOTE,
  saleMovementRow,
} from "../inventory/sale-movement";
import { writeStockAdjusted } from "../inventory/stock-audit";
import { applyStockMovements, type StockMovementRow } from "../inventory/stock-movements";
import { loadLiveUnitsPerBoxByProduct } from "../orders/live-pack-map";
import { orderStockReference } from "../orders/order-stock";
import type { ResolvedLineItem } from "./return-line-items";
import {
  PACK_LINE_SELECT,
  bookedOutByProduct,
  capBasis,
  shelfPiecesOf,
  shippedQtyOf,
  soldQtyForProduct,
  type OrderLineForPieces,
  type PriorReturned,
  type ShelfGap,
} from "./returns-pieces.util";
import type { ProductPackBasis } from "./returns-restock-pieces";

const EPS = 1e-6;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** What the person reads when some of what they sent back was already in stock. */
export const ALREADY_BACK_MESSAGE = "Already back in stock.";
/** The same, when they sent it back as damaged. */
export const DAMAGED_MESSAGE = "Marked as damaged and taken out of stock.";
export interface AlreadyBack {
  productId: string;
  qty: number;
}

/** The pieces one item set aside on one order line, in the line's own unit. */
export interface AsideTake {
  index: number;
  line: OrderLineForPieces;
  qty: number;
}

/**
 * How much of each payload item is already back in stock, in the line's own unit, by the item's position. Several items of one
 * product share one count. A product whose prior returns or pack can't be read sets nothing aside: `create()` answers it.
 */
export function alreadyBackByItem(args: {
  role: string | undefined;
  lines: readonly OrderLineForPieces[];
  items: ReadonlyArray<{ productId: string; qty?: unknown; unit?: unknown }>;
  resolved: ReadonlyMap<number, ResolvedLineItem>;
  packBases: Map<string, ProductPackBasis>;
  shelf: ReadonlyMap<string, ShelfGap>;
  prior: Readonly<Record<string, PriorReturned | undefined>>;
  priorByLine: ReadonlyMap<string, number>;
}): { aside: Map<number, number>; takes: AsideTake[] } {
  const out = new Map<number, number>();
  const takes: AsideTake[] = [];
  const back = args.lines.filter((l) => l.status !== "CANCELLED" && Number(l.releasedQty ?? 0) > 0);
  const leftBack = new Map(back.map((l) => [l.id as string, Number(l.releasedQty)]));
  const leftOfProduct = new Map<string, number>();
  const leftOfLine = new Map<string, number>();
  args.items.forEach((item, index) => {
    const mine = back.filter((l) => l.productId === item.productId);
    if (mine.length === 0 || item.unit != null) return;
    const r = args.resolved.get(index);
    const qty = Number(r ? r.qty : item.qty);
    if (!(qty > 0)) return;
    const from = r?.orderItemId ? mine.filter((l) => l.id === r.orderItemId) : mine;

    let want = qty;
    if (args.role !== "DRIVER") {
      const cap = capBasis(args.packBases, item.productId);
      const factor = cap.mode === "pieces" ? cap.factor : 1;
      const prior = args.prior[item.productId];
      if (prior && "unknown" in prior && cap.mode === "pieces") return;
      const shelf = shelfPiecesOf(args.shelf, item.productId) / factor;
      const returned = !prior ? 0 : "unknown" in prior ? prior.lineUnits : prior.pieces / factor;
      const product =
        leftOfProduct.get(item.productId) ??
        soldQtyForProduct({ lineItems: [...args.lines] }, item.productId) + shelf - returned;
      const line = !r?.orderItemId
        ? product
        : (leftOfLine.get(r.orderItemId) ??
          shippedQtyOf(r.line) + shelf - (args.priorByLine.get(r.orderItemId) ?? 0) / factor);
      const real = Math.min(qty, Math.max(0, Math.min(product, line)));
      leftOfProduct.set(item.productId, product - real);
      if (r?.orderItemId) leftOfLine.set(r.orderItemId, line - real);
      want = qty - real;
    }
    let aside = 0;
    for (const l of from) {
      const take = Math.min(want - aside, leftBack.get(l.id as string) ?? 0);
      if (!(take > EPS)) continue;
      leftBack.set(l.id as string, r3((leftBack.get(l.id as string) ?? 0) - take));
      aside += take;
      takes.push({ index, line: l, qty: take });
    }
    if (aside > EPS) out.set(index, r3(aside));
  });
  return { aside: out, takes };
}

/** The items' already-back counts, one entry per product, for the answer. */
export function alreadyBackSummary(
  items: ReadonlyArray<{ productId: string }>,
  aside: ReadonlyMap<number, number>,
): AlreadyBack[] {
  const byProduct = new Map<string, number>();
  for (const [index, qty] of aside) {
    const { productId } = items[index]!;
    byProduct.set(productId, r3((byProduct.get(productId) ?? 0) + qty));
  }
  return [...byProduct].map(([productId, qty]) => ({ productId, qty }));
}

/** The same count for the inline door, in PIECES: what these orders of this customer released of each product. */
export async function releasedPiecesByProduct(
  db: any,
  customerId: string,
  orderIds: readonly string[],
  productIds: readonly string[],
): Promise<Map<string, number>> {
  const lines: any[] =
    orderIds.length === 0
      ? []
      : ((await db.orderItem.findMany({
          where: {
            orderId: { in: [...orderIds] },
            order: { customerId },
            productId: { in: [...productIds] },
            status: { not: "CANCELLED" },
            releasedQty: { gt: 0 },
          },
          select: PACK_LINE_SELECT,
        })) ?? []);
  const out = new Map<string, number>();
  if (lines.length === 0) return out;
  const packs = await loadLiveUnitsPerBoxByProduct(db, [...productIds]);
  for (const l of lines) {
    const pieces = toPieces(l, Number(l.releasedQty), packs.get(l.productId));
    out.set(l.productId, r3((out.get(l.productId) ?? 0) + pieces));
  }
  return out;
}

/** Set-aside counts in PIECES per product, each through its own line's pack. */
export async function asidePieces(
  db: any,
  takes: readonly AsideTake[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (takes.length === 0) return out;
  const idOf = (t: AsideTake) => t.line.productId as string;
  const packs = await loadLiveUnitsPerBoxByProduct(db, [...new Set(takes.map(idOf))]);
  for (const t of takes)
    out.set(idOf(t), r3((out.get(idOf(t)) ?? 0) + toPieces(t.line, t.qty, packs.get(idOf(t)))));
  return out;
}

/** The pieces `writeOffDamaged` took out so far on this order, per product. */
async function writtenOffPieces(
  tx: any,
  orderId: string,
  productIds: readonly string[],
): Promise<Map<string, number>> {
  const rows: any[] =
    (await tx.stockMovement.findMany({
      where: {
        reference: orderStockReference(orderId),
        type: MovementType.ADJUSTMENT,
        notes: NOT_DELIVERED_DAMAGED_NOTE,
        productId: { in: [...productIds] },
      },
      select: { productId: true, quantity: true },
    })) ?? [];
  const out = new Map<string, number>();
  for (const m of rows) out.set(m.productId, r3((out.get(m.productId) ?? 0) - Number(m.quantity)));
  return out;
}

/**
 * An order whose damaged goods are billed again takes them out once: the write-off did it already, so its SALE rows show
 * that much less than its lines say left. Per product, in PIECES: `gone` is written off, `owed` the part of it the SALE
 * rows leave out. Sound goods that go out or come back later settle `owed` on the SALE rows, so it counts once.
 */
export async function damagedNotOut(
  tx: any,
  orderId: string,
  productIds: readonly string[],
): Promise<Map<string, { gone: number; owed: number }>> {
  const result = new Map<string, { gone: number; owed: number }>();
  const written = await writtenOffPieces(tx, orderId, productIds);
  if (written.size === 0) return result;
  const lines: any[] = await tx.orderItem.findMany({
    where: { orderId, productId: { in: [...written.keys()] }, status: { not: "CANCELLED" } },
    select: PACK_LINE_SELECT,
  });
  const packs = await loadLiveUnitsPerBoxByProduct(tx, [...written.keys()]);
  const out = await bookedOutByProduct(tx, orderId);
  for (const [productId, gone] of written) {
    const left = lines
      .filter((l) => l.productId === productId)
      .reduce((n, l) => n + toPieces(l, shippedQtyOf(l), packs.get(productId)), 0);
    const owed = Math.min(gone, Math.max(0, r3(left - (out.get(productId) ?? 0))));
    result.set(productId, { gone, owed });
  }
  return result;
}

/**
 * Goods of an order come back sound and go on the shelf: the broken ones its stock rows still leave out (`damagedNotOut`)
 * can't be among them, so they come off, never more than came back. The caller holds the product locks.
 */
export async function settleDamagedOnReturn(
  tx: any,
  tenantId: string,
  orderId: string,
  restocked: ReadonlyMap<string, number>,
  performedById: string | null,
): Promise<void> {
  const rows: StockMovementRow[] = [];
  for (const [productId, { owed }] of await damagedNotOut(tx, orderId, [...restocked.keys()])) {
    const row = await saleMovementRow(tx, {
      productId,
      quantity: -Math.min(owed, restocked.get(productId) ?? 0),
      reference: orderStockReference(orderId),
      notes: SALE_OUT_AGAIN_NOTE,
      performedById,
    });
    if (row) rows.push(row);
  }
  if (rows.length > 0) await applyStockMovements(tx, tenantId, rows);
}

/**
 * Takes goods that are back in stock and were sent back as damaged out again: one ordinary DAMAGED adjustment per order and
 * product, on the order's own reference, with the audit row every adjustment writes. Never more than the pieces released on
 * that order and product minus what was already written off this way, so a repeat writes nothing. An Undo leaves it: broken
 * goods stay broken. Low stock never refuses it.
 *
 * Runs under the caller's customer lock and Order row locks. `lockProductIds` are the products the caller's restock moves
 * next, so every product row is taken in one ordered go.
 */
export async function writeOffDamaged(
  tx: any,
  args: {
    tenantId: string;
    customerId: string;
    orderIds: readonly string[];
    pieces: ReadonlyMap<string, number>;
    lockProductIds?: readonly string[];
    performedById: string | null;
  },
): Promise<void> {
  const left = new Map(args.pieces);
  const productIds = [...left.keys()];
  if (productIds.length === 0) return;
  await lockProductsForStock(tx, args.tenantId, [...productIds, ...(args.lockProductIds ?? [])]);
  const rows: StockMovementRow[] = [];
  for (const orderId of new Set(args.orderIds)) {
    const released = await releasedPiecesByProduct(tx, args.customerId, [orderId], productIds);
    if (released.size === 0) continue;
    const gone = await writtenOffPieces(tx, orderId, productIds);
    for (const [productId, pieces] of released) {
      const take = r3(Math.min(left.get(productId) ?? 0, pieces - (gone.get(productId) ?? 0)));
      if (!(take > EPS)) continue;
      left.set(productId, r3(left.get(productId)! - take));
      rows.push({
        productId,
        type: MovementType.ADJUSTMENT,
        quantity: -take,
        average: "keep",
        reference: orderStockReference(orderId),
        notes: NOT_DELIVERED_DAMAGED_NOTE,
        reason: AdjustmentReason.DAMAGED,
        performedById: args.performedById,
      });
    }
  }
  if (rows.length === 0) return;
  const applied = await applyStockMovements(tx, args.tenantId, rows);
  await writeStockAdjusted(tx, {
    tenantId: args.tenantId,
    planned: rows,
    applied,
    performedById: args.performedById,
  });
}

/** The resolved items of a return, each less the part that is back in stock already. */
export const lessAside = <T extends { index: number; qty: number; pieces: number | null }>(
  resolved: T[],
  aside: ReadonlyMap<number, number>,
): T[] =>
  resolved.map((r) => {
    const off = aside.get(r.index);
    if (!off) return r;
    const qty = Math.round((r.qty - off) * 1000) / 1000;
    return { ...r, qty, pieces: r.pieces == null ? null : (r.pieces / r.qty) * qty };
  });
