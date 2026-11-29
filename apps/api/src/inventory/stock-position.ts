import { ProductKind, PurchaseOrderStatus } from "@prisma/client";
// Type-only: @routeflow/types has no compiled entry, so a value import would crash `node dist/main.js`.
import type { StockPositionItem, StockPositionResponse } from "@routeflow/types";
import { roundQty } from "../common/invoiced-sales";
import { openOrderLinesWithOrderCount, type OpenOrderLinesDb } from "../orders/open-order-lines";
import { CARD_OPEN_STATUSES, cardRemainingQty } from "../products/product-open-orders.service";

/** Most product ids one call reads. Mirrors @routeflow/types MAX_STOCK_POSITION_IDS (pinned by the spec). */
export const MAX_STOCK_POSITION_IDS = 200;

/** POs whose lines count: SENT and PARTIAL as Incoming, DRAFT as "In drafts". */
const OPEN_PO_STATUSES: PurchaseOrderStatus[] = [
  PurchaseOrderStatus.DRAFT,
  PurchaseOrderStatus.SENT,
  PurchaseOrderStatus.PARTIAL,
];

/** Newest open ORDERS read for "Reserved"; a full window reports `reservedComplete: false`. */
export const RESERVED_ORDER_CAP = 2000;

interface StockProductRow {
  id: string;
  currentStock: unknown;
  kind: ProductKind;
}
interface StockPoRow {
  id: string;
  status: PurchaseOrderStatus;
  items: { productId: string; qtyOrdered: unknown; qtyReceived: unknown }[];
}

/**
 * The slice of the tenant-scoped client (`prisma.forTenant()`) this read uses. Rows come back
 * as `unknown[]` and are cast once below, next to the `select` that fixes their shape.
 */
export interface StockPositionDb extends OpenOrderLinesDb {
  product: { findMany(args: any): Promise<unknown[]> };
  purchaseOrder: { findMany(args: any): Promise<unknown[]> };
}

/** Decimal(10,3) columns: Prisma.Decimal or string in, a 3 dp number out. */
const num = (v: unknown): number => Math.round(Number(v ?? 0) * 1000) / 1000;

/**
 * W-1478: where each product stands, in PIECES. Read-only; `db` is the tenant-scoped client
 * (`prisma.forTenant()`). Reserved is the product page's open-orders rule (one definition): what the
 * open orders (CARD_OPEN_STATUSES, counter sales excluded) still owe, via `cardRemainingQty`.
 * `opts` is an object so a per-location filter is one field later.
 */
export async function readStockPositions(
  db: StockPositionDb,
  tenantId: string,
  productIds: string[],
  opts: { excludePoId?: string } = {},
): Promise<StockPositionResponse> {
  const ids = [...new Set(productIds.filter(Boolean))].slice(0, MAX_STOCK_POSITION_IDS);
  if (ids.length === 0) return { items: [], reservedComplete: true };

  const [productRows, open, poRows] = await Promise.all([
    db.product.findMany({
      where: { id: { in: ids } },
      select: { id: true, currentStock: true, kind: true },
    }),
    openOrderLinesWithOrderCount(db, {
      tenantId,
      productId: ids,
      statuses: CARD_OPEN_STATUSES,
      take: RESERVED_ORDER_CAP,
      excludeCounterSales: true,
    }),
    // Read THROUGH PurchaseOrder: its tenantId is always set, while an older nested-created line may
    // carry a NULL one that a tenant-scoped line read would drop (B929).
    db.purchaseOrder.findMany({
      where: {
        items: { some: { productId: { in: ids } } },
        status: { in: OPEN_PO_STATUSES },
        ...(opts.excludePoId ? { id: { not: opts.excludePoId } } : {}),
      },
      select: {
        id: true,
        status: true,
        items: {
          where: { productId: { in: ids } },
          select: { productId: true, qtyOrdered: true, qtyReceived: true },
        },
      },
    }),
  ]);

  const products = productRows as StockProductRow[];
  const pos = poRows as StockPoRow[];

  const held = new Map<string, number>();
  for (const l of open.lines) {
    const left = cardRemainingQty(l);
    if (left > 0) held.set(l.productId, (held.get(l.productId) ?? 0) + left);
  }

  const incoming = new Map<string, { pieces: number; pos: Set<string>; draft: number }>();
  for (const po of pos) {
    for (const l of po.items ?? []) {
      const left = Math.max(num(l.qtyOrdered) - num(l.qtyReceived), 0);
      const e = incoming.get(l.productId) ?? { pieces: 0, pos: new Set<string>(), draft: 0 };
      if (po.status === PurchaseOrderStatus.DRAFT) e.draft += left;
      else if (left > 0) {
        e.pieces += left;
        e.pos.add(po.id);
      }
      incoming.set(l.productId, e);
    }
  }

  const byId = new Map<string, StockProductRow>(products.map((p) => [p.id, p]));
  const items: StockPositionItem[] = [];
  for (const id of ids) {
    const p = byId.get(id);
    if (!p) continue;
    const inc = incoming.get(id);
    const recipe = p.kind === ProductKind.RECIPE;
    const available = num(p.currentStock);
    const reserved = roundQty(held.get(id) ?? 0);
    items.push({
      productId: id,
      availablePieces: recipe ? null : available,
      reservedPieces: recipe ? null : reserved,
      onHandPieces: recipe ? null : num(available + reserved),
      incomingPieces: num(inc?.pieces),
      incomingPoCount: inc?.pos.size ?? 0,
      draftPieces: num(inc?.draft),
    });
  }
  return { items, reservedComplete: open.ordersRead < RESERVED_ORDER_CAP };
}
