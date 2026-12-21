import type { PrismaService } from "../prisma/prisma.service";
import { LIVE_BACKORDER_ORDER_STATUSES } from "../orders/backorder-marker";

type Db = ReturnType<PrismaService["forTenant"]>;

/**
 * W-2476: the Backorder report. The order lines whose `backorderedPieces` marker is above 0, across orders. The marker is
 * PIECES sold past stock, written at sale time and informational only: 0 means "not backordered" OR "unknown" (old
 * orders were never backfilled), and delivery does not reduce it. So the default is the LIVE orders (the same set the
 * order-page tag uses, `LIVE_BACKORDER_ORDER_STATUSES`, pinned to packages/types by the parity specs); `all` adds
 * delivered orders for history. A cancelled order, a draft, a refused order and a cancelled line are never listed.
 *
 * Read ORDER-first through the tenant-scoped client, so the scope is the order's. A nested-create OrderItem with no
 * tenantId is now refused by the OrderItem_tenantId_nn CHECK (validated in migration
 * 20260920220100_t6_tenantid_check_validate); order-first stays right for rows that predate it. No money is selected or returned: pieces and quantities only. The ordered
 * quantity is in the line's own unit (`unitLabel`), the marker in pieces: they are shown side by side, never subtracted.
 */
export const BACKORDER_REPORT_CAP = 1000;

export type BackorderStatusFilter = "live" | "all";

/** `all` = the live statuses plus delivered. Never DRAFT, CANCELLED or REFUSED. */
const ALL_ORDER_STATUSES = [...LIVE_BACKORDER_ORDER_STATUSES, "DELIVERED"];

export interface BackorderReportQuery {
  /** The report period as calendar-day stamps (`reportPeriod`: UTC-midnight start, last ms of the end day). */
  fromDate: Date;
  toDate: Date;
  customerId?: string;
  productId?: string;
  status?: BackorderStatusFilter;
}

export interface BackorderReportRow {
  orderItemId: string;
  orderId: string;
  orderNumber: string | null;
  /** `orderDate ?? createdAt` */
  orderDate: Date;
  customerId: string;
  customerName: string;
  productId: string | null;
  /** The product's name, or the line's own free-text name for an unlisted line. */
  productName: string;
  /** Quantity ordered, in `unitLabel`. */
  qty: number;
  unitLabel: string | null;
  /** PIECES short at order time. */
  backorderedPieces: number;
  orderStatus: string;
}

export interface BackorderReport {
  rows: BackorderReportRow[];
  /** True when more than BACKORDER_REPORT_CAP lines matched: the rows are the newest ones. */
  truncated: boolean;
}

/** The order shape the select below returns (the where/select literals are cast: the statuses are enum strings). */
interface FetchedOrder {
  id: string;
  orderNumber: string | null;
  status: string;
  orderDate: Date | null;
  createdAt: Date;
  customerId: string;
  customer: { id: string; businessName: string } | null;
  lineItems: Array<{
    id: string;
    productId: string | null;
    name: string | null;
    product: { id: string; name: string } | null;
    qty: { toString(): string } | number;
    unitLabel: string | null;
    backorderedPieces: { toString(): string } | number;
  }>;
}

export async function readBackorderReport(
  db: Db,
  q: BackorderReportQuery,
): Promise<BackorderReport> {
  const lineWhere = {
    backorderedPieces: { gt: 0 },
    status: { not: "CANCELLED" },
    ...(q.productId ? { productId: q.productId } : {}),
  };
  // census: X backorder report: order lines, read order-first (never orderItem.tenantId), no invoice or money
  const found = await db.order.findMany({
    where: {
      status: { in: q.status === "all" ? ALL_ORDER_STATUSES : [...LIVE_BACKORDER_ORDER_STATUSES] },
      OR: [
        { orderDate: { gte: q.fromDate, lte: q.toDate } },
        { orderDate: null, createdAt: { gte: q.fromDate, lte: q.toDate } },
      ],
      ...(q.customerId ? { customerId: q.customerId } : {}),
      lineItems: { some: lineWhere },
    } as never,
    select: {
      id: true,
      orderNumber: true,
      status: true,
      orderDate: true,
      createdAt: true,
      customerId: true,
      customer: { select: { id: true, businessName: true } },
      lineItems: {
        where: lineWhere,
        orderBy: { position: "asc" },
        select: {
          id: true,
          productId: true,
          name: true,
          product: { select: { id: true, name: true } },
          qty: true,
          unitLabel: true,
          backorderedPieces: true,
        },
      },
    } as never,
    orderBy: { createdAt: "desc" },
    take: BACKORDER_REPORT_CAP + 1,
  });

  const orders = found as unknown as FetchedOrder[];
  const rows: BackorderReportRow[] = [];
  for (const o of orders) {
    for (const l of o.lineItems) {
      rows.push({
        orderItemId: l.id,
        orderId: o.id,
        orderNumber: o.orderNumber,
        orderDate: o.orderDate ?? o.createdAt,
        customerId: o.customerId,
        customerName: o.customer?.businessName ?? "",
        productId: l.productId,
        productName: l.product?.name ?? l.name ?? "",
        qty: Number(l.qty),
        unitLabel: l.unitLabel,
        backorderedPieces: Number(l.backorderedPieces),
        orderStatus: o.status,
      });
    }
  }
  rows.sort((a, b) => b.orderDate.getTime() - a.orderDate.getTime());
  return {
    rows: rows.slice(0, BACKORDER_REPORT_CAP),
    truncated: rows.length > BACKORDER_REPORT_CAP,
  };
}
