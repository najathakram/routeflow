import type { OrderStatus } from "@prisma/client";
import { ACCRUAL_REVENUE_STATUSES, roundQty } from "../common/invoiced-sales";

/** Invoices that were actually issued: DRAFT/VOID are not sales, a WRITTEN_OFF invoice was billed. */
const ISSUED_STATUSES = { notIn: [...ACCRUAL_REVENUE_STATUSES.notIn] };
/** Most order-line ids sent in one billed-invoice read (Postgres bind-parameter headroom). */
const BILLED_READ_CHUNK = 1000;

/** One order line of a product that can still owe an invoice, with what is left to bill. */
export interface OpenOrderLine {
  orderId: string;
  orderNumber: string | null;
  /** `orderDate ?? createdAt` — the business date of the order. */
  orderDate: Date;
  status: OrderStatus;
  customerId: string;
  customerName: string;
  orderItemId: string;
  productId: string;
  createdAt: Date;
  /** Ordered qty in the line's own stored unit: pieces, or BOXES on a box-unaware boxed line; convert with `toPieces`. */
  qty: number;
  /** Qty already on ISSUED invoices (never `OrderItem.invoicedQty`: a DRAFT invoice bumps it). */
  billedQty: number;
  /** Qty already delivered (`OrderItem.deliveredQty`); the card reads it for PARTIALLY_DELIVERED orders. */
  deliveredQty: number;
  /** `qty - billedQty`, always > 0 (billed-out lines are dropped). */
  remainingQty: number;
  /** The line's own sale-time split (raw, not the remainder's). */
  boxes: number | null;
  pieces: number | null;
  unitsPerBox: number | null;
  unitLabel: string | null;
  unitPrice: unknown;
  priceType: string | null;
}

export interface OpenOrderLinesQuery {
  tenantId: string;
  /** One product, or several (W-1478 stock position reads many in one go). */
  productId: string | string[];
  customerId?: string | null;
  /** Which order statuses count: `OPEN_ORDER_STATUSES`, or `BACKING_ORDER_STATUSES` for price history. */
  statuses: OrderStatus[];
  /** Max ORDERS read (newest first); an order can hold several lines of the product. */
  take: number;
  /** Drop one order (the one being edited). */
  excludeOrderId?: string | null;
  /** W-1870: drop several orders (the one being edited, and the order behind an edited invoice). */
  excludeOrderIds?: readonly string[];
  /** Skip `counterSale: true` orders (they are paid on the spot, never "to bill"). */
  excludeCounterSales?: boolean;
}

/** The slice of the tenant-scoped Prisma client this helper reads. */
export interface OpenOrderLinesDb {
  order: { findMany(args: any): Promise<any[]> };
  invoice: { findMany(args: any): Promise<any[]> };
}

/**
 * The ONE read of "open, un-billed order lines of a product" (G4): used by the customer price
 * history (open orders as pseudo-sales) and by the product page's Open orders card.
 *
 * Newest order first (`orderDate ?? createdAt`). Lines on CANCELLED status are skipped. A line's
 * billed qty is the sum over ISSUED invoices only, read THROUGH Invoice with an explicit tenantId
 * (never top-level invoiceItem.findMany: lines with a null tenantId would be dropped), and never
 * `OrderItem.invoicedQty`, which a DRAFT invoice bumps. Fully billed lines drop.
 */
export async function openOrderLinesForProduct(
  db: OpenOrderLinesDb,
  q: OpenOrderLinesQuery,
): Promise<OpenOrderLine[]> {
  return (await openOrderLinesWithOrderCount(db, q)).lines;
}

/** Same read, also reporting how many ORDERS were read (`=== take` means the window was full). */
export async function openOrderLinesWithOrderCount(
  db: OpenOrderLinesDb,
  q: OpenOrderLinesQuery,
): Promise<{ lines: OpenOrderLine[]; ordersRead: number }> {
  const { tenantId, customerId, statuses, take } = q;
  const productFilter = Array.isArray(q.productId) ? { in: q.productId } : q.productId;
  const skip = [...(q.excludeOrderIds ?? []), ...(q.excludeOrderId ? [q.excludeOrderId] : [])];
  const orders = await db.order.findMany({
    where: {
      tenantId,
      ...(customerId ? { customerId } : {}),
      status: { in: statuses },
      ...(q.excludeCounterSales ? { counterSale: false } : {}),
      // Order-level: any line of the product, whatever its status (CPH behaviour, 4c6e1c76d);
      // the CANCELLED cut is made at line level below.
      lineItems: { some: { productId: productFilter } },
      ...(skip.length ? { id: skip.length === 1 ? { not: skip[0] } : { notIn: skip } } : {}),
    },
    orderBy: [
      { orderDate: { sort: "desc", nulls: "last" } },
      { createdAt: "desc" },
      { id: "desc" },
    ],
    take,
    select: {
      id: true,
      orderNumber: true,
      orderDate: true,
      createdAt: true,
      status: true,
      customerId: true,
      customer: { select: { id: true, businessName: true } },
      lineItems: {
        where: { productId: productFilter, status: { not: "CANCELLED" } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }], // W-2852: never the order Postgres happens to return
        select: {
          id: true,
          createdAt: true,
          productId: true,
          unitPrice: true,
          priceType: true,
          boxes: true,
          pieces: true,
          unitsPerBox: true,
          unitLabel: true,
          qty: true,
          deliveredQty: true,
        },
      },
    },
  });

  const lineIds = orders.flatMap((o: any) => (o.lineItems ?? []).map((l: any) => l.id));
  const billed = new Map<string, number>();
  // Chunked so a wide read (many products x a full order window) never sends one huge IN list.
  // Each chunk's nested items filter matches its own where, so an invoice that spans two chunks
  // contributes each of its lines exactly once.
  for (let at = 0; at < lineIds.length; at += BILLED_READ_CHUNK) {
    const chunk = lineIds.slice(at, at + BILLED_READ_CHUNK);
    const billedInvoices = await db.invoice.findMany({
      where: {
        tenantId,
        status: ISSUED_STATUSES,
        items: { some: { orderItemId: { in: chunk } } },
      },
      select: {
        items: {
          where: { orderItemId: { in: chunk } },
          select: { orderItemId: true, qty: true },
        },
      },
    });
    for (const inv of billedInvoices as any[]) {
      for (const b of inv.items ?? []) {
        billed.set(b.orderItemId, (billed.get(b.orderItemId) ?? 0) + Number(b.qty));
      }
    }
  }

  const out: OpenOrderLine[] = [];
  for (const ord of orders as any[]) {
    for (const it of ord.lineItems ?? []) {
      const billedQty = billed.get(it.id) ?? 0;
      const remainingQty = roundQty(Number(it.qty) - billedQty);
      if (!(remainingQty > 0)) continue;
      out.push({
        orderId: ord.id,
        orderNumber: ord.orderNumber ?? null,
        orderDate: new Date(ord.orderDate ?? ord.createdAt),
        status: ord.status,
        customerId: ord.customerId ?? ord.customer?.id,
        customerName: ord.customer?.businessName ?? "",
        orderItemId: it.id,
        productId: it.productId,
        createdAt: it.createdAt,
        qty: Number(it.qty),
        billedQty,
        deliveredQty: Number(it.deliveredQty ?? 0),
        remainingQty,
        boxes: it.boxes ?? null,
        pieces: it.pieces ?? null,
        unitsPerBox: it.unitsPerBox ?? null,
        unitLabel: it.unitLabel ?? null,
        unitPrice: it.unitPrice,
        priceType: it.priceType ?? null,
      });
    }
  }
  return { lines: out, ordersRead: (orders as any[]).length };
}
