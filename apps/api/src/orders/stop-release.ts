/**
 * W-2853: goods a driver didn't deliver go back in stock when their stop closes, and come out again when that close is
 * taken back. One function for both directions: it works out what each live line of an order SHOULD have released and
 * moves only the difference, so a repeat moves nothing.
 *
 *  - The order is DELIVERED or REFUSED by a stop: `qty - max(deliveredQty, billed on an issued invoice)`, never below 0.
 *  - Any other status: 0.
 *  - Closed, but on no stop now (handed over after Deliver again, or taken off its run): what it has, neither more nor less.
 *
 * A piece an issued invoice charges stays out: Record return is the one way back for it, because it credits it too.
 * The count lives on the line (`OrderItem.releasedQty`, the line's own unit) and the stock on the order's own SALE rows, one
 * row per product and call. Never more goes back than those rows show as out. Taking pieces out again never refuses for low
 * stock: the goods are on the van either way.
 *
 * Runs in the caller's transaction, under the Order row locks, BEFORE the invoices are touched (Order, Products, the rest).
 */
import { OrderStatus } from "@prisma/client";
import { lockProductsForStock } from "../common/product-locks";
import { evidenceOrigin, isEvidenceRow } from "../invoices/delivered-basis-by-line";
import { ISSUED_DEPOSIT_MIRROR_STATUSES } from "../invoices/invoice-status-sets";
import {
  SALE_NOT_DELIVERED_NOTE,
  SALE_OUT_AGAIN_NOTE,
  saleMovementRow,
} from "../inventory/sale-movement";
import { applyStockMovements, type StockMovementRow } from "../inventory/stock-movements";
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
  /** The caller restates an issued deposit invoice to what was delivered later in this transaction (`completeWithPayment`). */
  restatesDeposit?: boolean;
}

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
  if (short.length === 0 && !lines.some(has)) return;

  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: { status: true, fulfillPath: true, routeRunStopId: true },
  });
  if (order && CLOSED.includes(order.status) && !order.routeRunStopId) return;
  const target = new Map<string, number>(lines.map((l) => [l.id, 0]));
  if (order && CLOSED.includes(order.status) && short.length > 0)
    for (const l of await undelivered(tx, orderId, order, lines, short, opts))
      target.set(l.id, l.unbilled);
  const changed = lines.filter((l) => Math.abs(target.get(l.id)! - has(l)) > EPS);
  if (changed.length === 0) return;

  const productIds = [...new Set(changed.map((l) => l.productId as string))];
  await applyStockMovements(
    tx,
    opts.tenantId as string,
    async () => {
      const packs = await loadLiveUnitsPerBoxByProduct(tx, productIds);
      const pieces = (l: any, qty: number) => toPieces(l, qty, packs.get(l.productId));
      const out = await bookedOutByProduct(tx, orderId);
      const rows: StockMovementRow[] = [];
      for (const productId of productIds) {
        const mine = changed.filter((l) => l.productId === productId);
        const back = () =>
          r3(mine.reduce((n, l) => n + pieces(l, target.get(l.id)!) - pieces(l, has(l)), 0));
        capAtBookedOut(mine, target, has, pieces, r3(back() - (out.get(productId) ?? 0)));
        const quantity = back();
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

/** Per line, in its own unit: what a stop left undelivered, split by whether an issued invoice charges it. */
async function undelivered(
  tx: any,
  orderId: string,
  order: { status: string; fulfillPath?: string | null; routeRunStopId: string | null },
  lines: any[],
  short: any[],
  opts: StopReleaseOptions,
): Promise<Array<{ id: string; productId: string; unbilled: number; billed: number }>> {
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

  const live: any[] =
    (await tx.invoice.findMany({
      where: { orderId, status: { not: "VOID" } },
      select: {
        status: true,
        deliveryBatchId: true,
        depositPercent: true,
        items: { select: INVOICE_ITEM_PACK_SELECT },
      },
    })) ?? [];
  // The one issued invoice the close itself restates (`rebuildIssuedDepositMirrorOnDelivery`) ends at what was delivered.
  const restated =
    opts.restatesDeposit &&
    order.status === OrderStatus.DELIVERED &&
    order.fulfillPath !== "SHIP" &&
    live.length === 1 &&
    live[0].deliveryBatchId == null &&
    live[0].depositPercent != null &&
    ISSUED_DEPOSIT_MIRROR_STATUSES.includes(live[0].status);
  const issued = restated ? [] : live.filter((i) => i.status !== "DRAFT");
  const billed =
    issued.length === 0
      ? { byLine: new Map<string, number>(), unattributed: new Map<string, number>() }
      : invoicedQtyFromInvoices(issued, await standardPackBases(tx, orderId, lines));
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
 * For the office's order page: stamps `undeliveredBilledQty` on each line whose undelivered goods an issued invoice charges and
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
