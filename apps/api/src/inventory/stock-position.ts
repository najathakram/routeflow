import { ItemStatus, OrderStatus, ProductKind, PurchaseOrderStatus } from "@prisma/client";
// Type-only: @routeflow/types has no compiled entry, so a value import would crash `node dist/main.js`.
import type { StockPositionItem, StockPositionResponse } from "@routeflow/types";
import { toPieces } from "@routeflow/pricing";
import { roundQty } from "../common/invoiced-sales";
import { effectiveUnitCost } from "./effective-unit-cost";

/** Most product ids one call reads. Mirrors @routeflow/types MAX_STOCK_POSITION_IDS (pinned by the spec). */
export const MAX_STOCK_POSITION_IDS = 200;

/** POs whose lines count: SENT and PARTIAL as Incoming, DRAFT as "In drafts". */
const OPEN_PO_STATUSES: PurchaseOrderStatus[] = [
  PurchaseOrderStatus.DRAFT,
  PurchaseOrderStatus.SENT,
  PurchaseOrderStatus.PARTIAL,
];

/**
 * Owner ruling 2026-11-30: "On hand" is what is in the building until it is delivered. Stock leaves
 * `currentStock` when an order is placed (CREATE / PROMOTE), so the placed orders whose goods are still
 * in the building are added back: PENDING, CONFIRMED, and the undelivered rest of PARTIALLY_DELIVERED (a
 * partial delivery is not a stock movement, order-pd-quantities.ts). OUT_FOR_DELIVERY goods are on a
 * truck, not in the building, so they are left out. Billing plays no part: an order invoiced at order
 * time (invoice.depositCollectAtOrder) is still in the building.
 */
export const IN_BUILDING_ORDER_STATUSES: OrderStatus[] = [
  OrderStatus.PENDING,
  OrderStatus.CONFIRMED,
  OrderStatus.PARTIALLY_DELIVERED,
];

/** Newest placed ORDERS read for "Reserved"; a full window reports `reservedComplete: false`. */
export const RESERVED_ORDER_CAP = 2000;

interface StockProductRow {
  id: string;
  currentStock: unknown;
  kind: ProductKind;
  /** The live pack: sizes a line that did not snapshot its own (an old-style boxed line). */
  unitsPerBox: unknown;
  /** Cost columns: read only for a caller who may see cost (W-1479). */
  averageCost?: unknown;
  costingMethod?: string;
  standardCost?: unknown;
  pricePerUnit?: unknown;
}
interface StockOrderRow {
  lineItems: {
    productId: string;
    qty: unknown;
    deliveredQty: unknown;
    boxes: unknown;
    pieces: unknown;
    unitsPerBox: unknown;
    unitLabel: unknown;
  }[];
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
export interface StockPositionDb {
  order: { findMany(args: any): Promise<unknown[]> };
  product: { findMany(args: any): Promise<unknown[]> };
  purchaseOrder: {
    findMany(args: any): Promise<unknown[]>;
    findFirst(args: any): Promise<unknown>;
  };
}

/** Decimal(10,3) columns: Prisma.Decimal or string in, a 3 dp number out. */
const num = (v: unknown): number => Math.round(Number(v ?? 0) * 1000) / 1000;

/** The per-piece `unitCost` of the newest RECEIVED purchase order's line for one product (id desc breaks a tie). */
async function lastReceivedCost(db: StockPositionDb, productId: string) {
  const po = (await db.purchaseOrder.findFirst({
    where: { status: PurchaseOrderStatus.RECEIVED, items: { some: { productId } } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: {
      items: { where: { productId }, orderBy: { id: "desc" }, take: 1, select: { unitCost: true } },
    },
  })) as { items: { unitCost: unknown }[] } | null;
  const line = po?.items?.[0];
  return line ? { productId, unitCost: Number(line.unitCost) } : null;
}

/**
 * W-1478: where each product stands, in PIECES. Read-only; `db` is the tenant-scoped client
 * (`prisma.forTenant()`). Reserved is what placed orders still have to deliver from the building
 * (IN_BUILDING_ORDER_STATUSES, counter sales excluded): qty - deliveredQty per line. On hand = available + reserved.
 * `opts` is an object so a per-location filter is one field later.
 */
export async function readStockPositions(
  db: StockPositionDb,
  tenantId: string,
  productIds: string[],
  opts: { excludePoId?: string } = {},
  /** W-1479: the caller's `maySeeCost` answer (the service asks it). false: no cost key is read or returned. */
  canSeeCost = false,
): Promise<StockPositionResponse> {
  const ids = [...new Set(productIds.filter(Boolean))].slice(0, MAX_STOCK_POSITION_IDS);
  if (ids.length === 0) return { items: [], reservedComplete: true };

  const [productRows, orderRows, poRows, historyRows] = await Promise.all([
    db.product.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        currentStock: true,
        kind: true,
        unitsPerBox: true,
        ...(canSeeCost
          ? { averageCost: true, costingMethod: true, standardCost: true, pricePerUnit: true }
          : {}),
      },
    }),
    db.order.findMany({
      where: {
        tenantId,
        status: { in: IN_BUILDING_ORDER_STATUSES },
        counterSale: false,
        lineItems: { some: { productId: { in: ids } } },
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: RESERVED_ORDER_CAP,
      select: {
        lineItems: {
          where: { productId: { in: ids }, status: { not: ItemStatus.CANCELLED } },
          select: {
            productId: true,
            qty: true,
            deliveredQty: true,
            boxes: true,
            pieces: true,
            unitsPerBox: true,
            unitLabel: true,
          },
        },
      },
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
    // W-1479: the newest RECEIVED order's line cost, ONE read per product so no window can hide an old
    // receipt. Through PurchaseOrder for the same reason (B929).
    canSeeCost ? Promise.all(ids.map((id) => lastReceivedCost(db, id))) : Promise.resolve([]),
  ]);

  const products = productRows as StockProductRow[];
  const pos = poRows as StockPoRow[];

  const orders = orderRows as StockOrderRow[];
  const livePack = new Map(products.map((p) => [p.id, p.unitsPerBox]));

  // A line's qty and deliveredQty are in its OWN stored unit (BOXES on an old-style boxed line with no
  // split), so both go through the order save's one conversion (SA-1086 `toPieces`), never local math.
  const held = new Map<string, number>();
  for (const o of orders) {
    for (const l of o.lineItems ?? []) {
      const pack = livePack.get(l.productId);
      const left = toPieces(l, l.qty, pack) - toPieces(l, l.deliveredQty ?? 0, pack);
      if (left > 0) held.set(l.productId, (held.get(l.productId) ?? 0) + left);
    }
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

  const lastCost = new Map<string, number>();
  for (const r of historyRows as ({ productId: string; unitCost: number } | null)[]) {
    if (r) lastCost.set(r.productId, r.unitCost);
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
      ...(canSeeCost
        ? {
            averageCost: effectiveUnitCost({
              costingMethod: p.costingMethod ?? "",
              averageCost: p.averageCost,
              standardCost: p.standardCost,
            }),
            lastPoCost: lastCost.get(id) ?? null,
            pricePerUnit: p.pricePerUnit != null ? Number(p.pricePerUnit) : null,
          }
        : {}),
    });
  }
  return { items, reservedComplete: orders.length < RESERVED_ORDER_CAP };
}
