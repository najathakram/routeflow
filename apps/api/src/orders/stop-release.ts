/**
 * W-2853: goods a driver didn't deliver go back in stock when their stop closes, and come out again when that close is
 * taken back. One function for both directions: it works out what each live line of an order SHOULD have released and
 * moves only the difference, so a repeat moves nothing.
 *
 *  - The order is DELIVERED or REFUSED by a stop: `qty - max(deliveredQty, billed)`, never below 0. Billed is every live
 *    invoice, drafts too, except the ones this very close restates to what was delivered.
 *  - Any other status: 0.
 *  - Closed, but on no stop now (handed over after Deliver again, or taken off its run): what it has, neither more nor less.
 *  - Something billed more after the close (`lowerReleaseToBilled`): the same sum, but it only ever lowers what a line has,
 *    and pieces written off as damaged since don't leave stock a second time.
 *
 * A piece a live invoice charges stays out: Record return is the one way back for it, because it credits it too.
 * The count lives on the line (`OrderItem.releasedQty`, the line's own unit) and the stock on the order's own SALE rows, one
 * row per product and call. Never more goes back than those rows show as out. Taking pieces out again never refuses for low
 * stock: the goods are on the van either way.
 *
 * Runs in the caller's transaction, under the Order row locks, BEFORE the invoices are touched (Order, Products, the rest).
 */
import { OrderStatus } from "@prisma/client";
import { lockProductsForStock } from "../common/product-locks";
import { evidenceOrigin, isEvidenceRow } from "../invoices/delivered-basis-by-line";
import { isCleanDraftPartition, isOpenOrderDraft } from "../invoices/invoice-partition";
import { ISSUED_DEPOSIT_MIRROR_STATUSES } from "../invoices/invoice-status-sets";
import {
  SALE_NOT_DELIVERED_NOTE,
  SALE_OUT_AGAIN_NOTE,
  saleMovementRow,
} from "../inventory/sale-movement";
import { applyStockMovements, type StockMovementRow } from "../inventory/stock-movements";
import { damagedNotOut } from "../returns/released-goods";
import { INVOICE_ITEM_PACK_SELECT, invoicedQtyFromInvoices } from "../returns/never-billed-gap";
import {
  bookedOutByProduct,
  returnedPiecesByProduct,
  standardPackBases,
} from "../returns/returns-pieces.util";
import { loadLiveUnitsPerBoxByProduct } from "./live-pack-map";
import { orderStockReference, STOCK_SETTLE_SELECT, toPieces } from "./order-stock";

const EPS = 1e-6;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const CLOSED: string[] = [OrderStatus.DELIVERED, OrderStatus.REFUSED];

export interface StopReleaseOptions {
  tenantId: string | null | undefined;
  performedById?: string | null;
  /** The caller restates the order's invoices to what was delivered later in this transaction (`completeWithPayment`). */
  restatesInvoices?: boolean;
  /** Something changed what is billed after the close: a release shrinks to what is still not charged, and never grows. */
  onlyLower?: boolean;
}

/** After a write that can bill more of an order (an invoice saved, or brought back from void), in its transaction. */
export const lowerReleaseToBilled = (tx: any, orderId: string, opts: StopReleaseOptions) =>
  settleRelease(tx, orderId, { ...opts, onlyLower: true });

export async function settleRelease(
  tx: any,
  orderId: string,
  opts: StopReleaseOptions,
): Promise<void> {
  const lines: any[] = (
    ((await tx.orderItem.findMany({
      where: { orderId, status: { not: "CANCELLED" }, productId: { not: null } },
      select: { ...STOCK_SETTLE_SELECT, position: true },
      orderBy: [{ position: "asc" }, { id: "asc" }],
    })) ?? []) as any[]
  ).filter((l) => l.productId);
  const has = (l: any) => Number(l.releasedQty) || 0;
  const short = lines.filter((l) => Number(l.qty) - Number(l.deliveredQty ?? 0) > EPS);
  if (!lines.some(has) && (short.length === 0 || opts.onlyLower)) return;

  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: { status: true, fulfillPath: true, routeRunStopId: true },
  });
  if (!opts.onlyLower && order && CLOSED.includes(order.status) && !order.routeRunStopId) return;
  const target = new Map<string, number>(lines.map((l) => [l.id, 0]));
  if (opts.onlyLower) {
    const live = await liveInvoices(tx, orderId);
    const open = new Map(
      (await uncharged(tx, orderId, lines, short, live)).map((l) => [l.id, l.unbilled]),
    );
    for (const l of lines) target.set(l.id, Math.min(has(l), open.get(l.id) ?? 0));
  } else if (order && CLOSED.includes(order.status) && short.length > 0)
    for (const l of await undelivered(tx, orderId, order, lines, short, opts))
      target.set(l.id, l.unbilled);
  const changed = lines.filter((l) => Math.abs(target.get(l.id)! - has(l)) > EPS);
  // Goods go out again in full (Undo, Deliver again): the damaged ones a later bill left out of the order's rows go with them.
  const allOut = !opts.onlyLower && !!order && !CLOSED.includes(order.status);
  const ids = (some: any[]) => [...new Set(some.map((l) => l.productId as string))];
  const owing = allOut ? await damagedNotOut(tx, orderId, ids(lines)) : new Map();
  const productIds = ids([...changed, ...lines.filter((l) => owing.get(l.productId)?.owed > 0)]);
  if (productIds.length === 0) return;

  await applyStockMovements(
    tx,
    opts.tenantId as string,
    async () => {
      const packs = await loadLiveUnitsPerBoxByProduct(tx, productIds);
      const pieces = (l: any, qty: number) => toPieces(l, qty, packs.get(l.productId));
      const out = await bookedOutByProduct(tx, orderId);
      const damaged =
        allOut || opts.onlyLower ? await damagedNotOut(tx, orderId, productIds) : new Map();
      const rows: StockMovementRow[] = [];
      for (const productId of productIds) {
        const mine = changed.filter((l) => l.productId === productId);
        const back = () =>
          r3(mine.reduce((n, l) => n + pieces(l, target.get(l.id)!) - pieces(l, has(l)), 0));
        capAtBookedOut(mine, target, has, pieces, r3(back() - (out.get(productId) ?? 0)));
        const { gone = 0, owed = 0 } = damaged.get(productId) ?? {};
        // billed again: what was written off as damaged is out already
        const outAlready = opts.onlyLower ? Math.min(-back(), gone - owed) : -owed;
        const quantity = r3(back() + outAlready);
        const row = await saleMovementRow(tx, {
          productId,
          quantity,
          reference: orderStockReference(orderId),
          notes: quantity > 0 ? SALE_NOT_DELIVERED_NOTE : SALE_OUT_AGAIN_NOTE,
          performedById: opts.performedById ?? null,
        });
        if (row) rows.push(row);
      }
      return rows;
    },
    { productIds },
  );
  for (const l of changed)
    await tx.orderItem.update({
      where: { id: l.id },
      data: { releasedQty: target.get(l.id) || null },
    });
}

/**
 * Several orders settled in one transaction: every product they may move is locked first, in the shared order, so two stops
 * with the same products never wait for each other.
 */
export async function lockReleaseProducts(
  tx: any,
  orderIds: readonly string[],
  opts: StopReleaseOptions,
): Promise<void> {
  if (orderIds.length < 2) return; // one order locks its own in order
  const lines: any[] = await tx.orderItem.findMany({
    where: {
      orderId: { in: [...orderIds] },
      status: { not: "CANCELLED" },
      productId: { not: null },
    },
    select: { productId: true, qty: true, deliveredQty: true, releasedQty: true },
  });
  const moves = lines.filter(
    (l) => Number(l.releasedQty) > 0 || Number(l.qty) - Number(l.deliveredQty ?? 0) > EPS,
  );
  if (moves.length > 0)
    await lockProductsForStock(
      tx,
      opts.tenantId,
      moves.map((l) => l.productId as string),
    );
}

/** Takes `over` pieces off the releases of one product's lines, last line first: more than the order booked out never goes back. */
function capAtBookedOut(
  lines: any[],
  target: Map<string, number>,
  has: (l: any) => number,
  pieces: (l: any, qty: number) => number,
  over: number,
): void {
  for (const l of [...lines].reverse()) {
    const perUnit = pieces(l, 1);
    const grows = target.get(l.id)! - has(l);
    if (!(over > EPS) || !(grows > EPS) || !(perUnit > 0)) continue;
    const cut = Math.min(grows, over / perUnit);
    target.set(l.id, Math.floor((target.get(l.id)! - cut) * 1000 + EPS) / 1000);
    over = r3(over - cut * perUnit);
  }
}

const liveInvoices = async (tx: any, orderId: string): Promise<any[]> =>
  (await tx.invoice.findMany({
    where: { orderId, status: { not: "VOID" } },
    select: {
      status: true,
      deliveryBatchId: true,
      depositPercent: true,
      items: { select: INVOICE_ITEM_PACK_SELECT },
    },
  })) ?? [];

/** Per line, in its own unit: what a stop left undelivered, split by whether a live invoice charges it. */
async function undelivered(
  tx: any,
  orderId: string,
  order: { status: string; fulfillPath?: string | null; routeRunStopId: string | null },
  lines: any[],
  short: any[],
  opts: StopReleaseOptions,
): Promise<UndeliveredLine[]> {
  // Only the stop the order is on now decides that a line stayed on the van. The rows of an earlier, refused stop say nothing
  // about goods that went out again.
  if (!order.routeRunStopId) return [];
  const evidence: any[] =
    (await tx.deliveryMutation.findMany({
      where: { orderId, routeRunStopId: order.routeRunStopId },
      select: {
        orderItemId: true,
        type: true,
        quantityDelivered: true,
        routeRunStopId: true,
        driverId: true,
      },
    })) ?? [];
  const onStop = new Set(
    evidence
      .filter((m) => isEvidenceRow(m) && evidenceOrigin(m) === "route")
      .map((m) => m.orderItemId),
  );
  const candidates = short.filter((l) => onStop.has(l.id));
  if (candidates.length === 0) return [];

  const live = await liveInvoices(tx, orderId);
  // The one issued invoice the close itself restates (`rebuildIssuedDepositMirrorOnDelivery`) ends at what was delivered.
  const depositRestated =
    opts.restatesInvoices &&
    order.status === OrderStatus.DELIVERED &&
    order.fulfillPath !== "SHIP" &&
    live.length === 1 &&
    live[0].deliveryBatchId == null &&
    live[0].depositPercent != null &&
    ISSUED_DEPOSIT_MIRROR_STATUSES.includes(live[0].status);
  // Its open drafts end there too, when they divide the lines cleanly (`reconcileOrderDeliveredInvoices` leaves any others).
  const draftsRestated = opts.restatesInvoices && isCleanDraftPartition(live);
  const charging = depositRestated
    ? []
    : live.filter((i) => !(draftsRestated && isOpenOrderDraft(i)));
  return uncharged(tx, orderId, lines, candidates, charging);
}

type UndeliveredLine = { id: string; productId: string; unbilled: number; billed: number };

/** The undelivered part of each of `candidates`, split by whether one of `invoices` charges it. `lines`: all the order's. */
async function uncharged(
  tx: any,
  orderId: string,
  lines: any[],
  candidates: any[],
  invoices: any[],
): Promise<UndeliveredLine[]> {
  const billed =
    invoices.length === 0
      ? { byLine: new Map<string, number>(), unattributed: new Map<string, number>() }
      : invoicedQtyFromInvoices(invoices, await standardPackBases(tx, orderId, lines));
  // An invoice line that names no order line counts against its product: delivered units first, then these.
  const loose = new Map(billed.unattributed);
  for (const l of lines) {
    const left = loose.get(l.productId) ?? 0;
    if (left > EPS) loose.set(l.productId, Math.max(0, left - Number(l.deliveredQty ?? 0)));
  }
  return candidates.map((l) => {
    const covered = Math.max(Number(l.deliveredQty ?? 0), billed.byLine.get(l.id) ?? 0);
    const open = Math.max(0, Number(l.qty) - covered);
    const charged = Math.min(open, loose.get(l.productId) ?? 0);
    if (charged > EPS) loose.set(l.productId, loose.get(l.productId)! - charged);
    const unbilled = r3(open - charged);
    const missing = r3(Number(l.qty) - Number(l.deliveredQty ?? 0));
    return { id: l.id, productId: l.productId, unbilled, billed: r3(missing - unbilled) };
  });
}

/**
 * For the office's order page: stamps `undeliveredBilledQty` on each line whose undelivered goods a live invoice charges and
 * no return has taken back yet. Those did not go back by themselves; Record return credits them. Reads nothing on an order with
 * no line delivered short.
 */
export async function attachUndeliveredBilled(
  db: any,
  order: {
    id: string;
    status: string;
    fulfillPath?: string | null;
    routeRunStopId: string | null;
    lineItems?: any[] | null;
  },
): Promise<void> {
  const lines = (order.lineItems ?? []).filter((l) => l.productId && l.status !== "CANCELLED");
  const short = lines.filter((l) => Number(l.qty) - Number(l.deliveredQty ?? 0) > EPS);
  if (!CLOSED.includes(order.status) || short.length === 0) return;
  const left = (await undelivered(db, order.id, order, lines, short, { tenantId: null })).filter(
    (l) => l.billed > EPS,
  );
  if (left.length === 0) return;
  const bases = await standardPackBases(db, order.id, lines);
  const returned = await returnedPiecesByProduct(db, order.id, bases);
  for (const l of left) {
    const back = returned[l.productId];
    const line = lines.find((x) => x.id === l.id);
    const pack = bases.get(l.productId);
    const factor = pack && "factor" in pack ? pack.factor : 1;
    if (back && ("unknown" in back || back.pieces >= l.billed * factor - EPS)) continue;
    line.undeliveredBilledQty = l.billed;
  }
}
