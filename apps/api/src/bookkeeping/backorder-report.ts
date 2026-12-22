import { OrderStatus, type Prisma } from "@prisma/client";
import type {
  BackorderReport as SharedReport,
  BackorderReportRow as SharedRow,
} from "@routeflow/types";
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
 * quantity is returned as stored (`qty` total pieces, plus `boxes`/`pieces`, `unitLabel`) for `invoiceLineQtyText`; the marker is in pieces: shown side by side, never subtracted.
 */
export const BACKORDER_REPORT_CAP = 1000;

export type BackorderStatusFilter = "live" | "all";

/** `all` = the live statuses plus delivered. Never DRAFT, CANCELLED or REFUSED. */
const LIVE_STATUSES: OrderStatus[] = Object.values(OrderStatus).filter((s) =>
  LIVE_BACKORDER_ORDER_STATUSES.has(s),
);
const ALL_ORDER_STATUSES: OrderStatus[] = [...LIVE_STATUSES, OrderStatus.DELIVERED];

export interface BackorderReportQuery {
  /** The report period as calendar-day stamps (`reportPeriod`: UTC-midnight start, last ms of the end day). */
  fromDate: Date;
  toDate: Date;
  /** The same days as real instants in the tenant's zone, half-open (`reportPeriod().period.instants`): for `createdAt`. */
  instants: { gte: Date; lt: Date };
  status?: BackorderStatusFilter;
}

export type BackorderReportRow = SharedRow<Date>;
export type BackorderReport = SharedReport<Date>;

export async function readBackorderReport(
  db: Db,
  q: BackorderReportQuery,
): Promise<BackorderReport> {
  const lineWhere: Prisma.OrderItemWhereInput = {
    backorderedPieces: { gt: 0 },
    status: { not: "CANCELLED" },
  };
  // census: X backorder report: order lines, read order-first (never orderItem.tenantId), no invoice or money
  const found = await db.order.findMany({
    where: {
      status: { in: q.status === "all" ? ALL_ORDER_STATUSES : LIVE_STATUSES },
      OR: [
        { orderDate: { gte: q.fromDate, lte: q.toDate } },
        { orderDate: null, createdAt: q.instants },
      ],
      lineItems: { some: lineWhere },
    },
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
          boxes: true,
          pieces: true,
          unitLabel: true,
          backorderedPieces: true,
        },
      },
    },
    orderBy: { createdAt: "desc" },
    take: BACKORDER_REPORT_CAP + 1,
  });

  const rows: BackorderReportRow[] = [];
  for (const o of found) {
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
        boxes: l.boxes,
        pieces: l.pieces,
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
