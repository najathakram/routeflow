import { OrderStatus, PriceType } from "@prisma/client";
import { roundMoney, tenantDayOf } from "@routeflow/pricing";
import { REAL_INVOICE_STATUSES } from "../common/invoiced-sales";
import { resolveZone } from "../common/tenant-time-zone";
import type { PrismaService } from "../prisma/prisma.service";

/** A tenant-scoped Prisma client: what `prisma.forTenant()` returns. */
export type PriceHistoryDb = ReturnType<PrismaService["forTenant"]>;

export type CustomerPriceHistory = Record<
  string,
  { lastPrice: number; stickyPrice: number | null; listPriceAtTime: number }
>;

/**
 * A customer's remembered per-product price (the "sticky" price): the newest-sale non-promo, non-unit-aware
 * order line that carried an original price. The ONE query behind `OrdersService.getCustomerPriceHistory` (which orders
 * bill from) and the units v2 Customer view (which must show the same price), so the two cannot drift.
 *
 * Tenant scoping comes from the caller's `forTenant()` client. PROMO lines are excluded (a promotion's net price is
 * transient); B606: unit-aware lines (`unitLabel` set) are excluded (a Case price is per-case money).
 *
 * SA-1068: a walk-in has no remembered price. Every counter walk-in sale shares ONE customer record, so one clerk's
 * above-list one-off would reach strangers. `Customer.isWalkIn` is `Boolean?` and most customers hold null, so the
 * filter keeps null AND false; a plain `isWalkIn: false` (or `{ not: true }`) would drop every null customer's memory.
 *
 * SA-1072: `lastPrice` is what the screen shows as "Last:". `stickyPrice` is what may price a line: the same newest row's
 * price when staff chose it (MANUAL), else null. A tier price above Retail comes back here as SPECIAL, and the number
 * alone can't tell it from an upsell. It's never "the newest MANUAL row": a newer line below list ends an upsell.
 *
 * n3 (owner ruling 12-01, lead 7328399827): a line on a PLAIN invoice (no order behind it; a real sale, not DRAFT, VOID or WRITTEN_OFF) is a paid
 * price too, under the same filters. Across orders and plain invoices the newest SALE wins (business dates, see below). A
 * line billed FROM an order is never read twice: only invoices with no `orderId` are read, so the order line counts for it.
 */
export async function loadCustomerPriceHistory(
  db: PriceHistoryDb,
  customerId: string,
): Promise<CustomerPriceHistory> {
  const notWalkIn = { OR: [{ isWalkIn: null }, { isWalkIn: false }] };
  const line = {
    originalPrice: { not: null },
    priceType: { not: PriceType.PROMO },
    unitLabel: null,
  } as const;
  const select = {
    id: true,
    productId: true,
    unitPrice: true,
    originalPrice: true,
    priceType: true,
  } as const;
  // Order side: ONE newest line per product, picked by the SALE DAY and then by when the sale was entered, never by
  // `updatedAt` (billing or delivery bumps an old line). Prisma cannot order a null `orderDate` by its `createdAt`
  // fallback, so dated and undated orders are two reads (each distinct per product, at most two rows a product) and the
  // newer sale is settled below.
  const orderLinesOf = (dated: boolean) =>
    db.orderItem.findMany({
      where: {
        order: {
          customerId,
          customer: notWalkIn,
          status: { notIn: [OrderStatus.CANCELLED] },
          orderDate: dated ? { not: null } : null,
        },
        ...line,
      },
      orderBy: [
        ...(dated ? [{ order: { orderDate: "desc" as const } }] : []),
        { order: { createdAt: "desc" as const } },
        { id: "desc" as const },
      ],
      distinct: ["productId"],
      select: { ...select, order: { select: { orderDate: true, createdAt: true } } },
    });
  const [datedOrderLines, undatedOrderLines, invoiceLines, zone] = await Promise.all([
    orderLinesOf(true),
    orderLinesOf(false),
    db.invoiceItem.findMany({
      where: {
        invoice: {
          customerId,
          customer: notWalkIn,
          orderId: null,
          // the same "a real sale" set the line readers use: no DRAFT, VOID or WRITTEN_OFF invoice sets a price
          status: REAL_INVOICE_STATUSES,
        },
        ...line,
      },
      // the newest SALE among plain invoices: its issue day, then when it was entered
      orderBy: [
        { invoice: { issueDate: "desc" } },
        { invoice: { createdAt: "desc" } },
        { id: "desc" },
      ],
      distinct: ["productId"],
      select: { ...select, invoice: { select: { issueDate: true, createdAt: true } } },
    }),
    tenantZoneOf(db, customerId),
  ]);
  // Across the two tables the newest SALE wins, compared on the tenant's sale DAY (an order's `orderDate` and an
  // invoice's `issueDate` are midnight-UTC stamps of that day; an undated order sells on the tenant's day of its entry
  // instant). Two sales on one day: the one entered later, then the higher line id. Never `updatedAt`.
  const stampDay = (d: Date | string) => new Date(d).toISOString().slice(0, 10);
  const entered = (d: Date | string | null | undefined) => (d == null ? 0 : new Date(d).getTime());
  const ranked = [
    ...[...datedOrderLines, ...undatedOrderLines].map((l) => ({
      l,
      day: l.order?.orderDate
        ? stampDay(l.order.orderDate)
        : l.order?.createdAt
          ? tenantDayOf(new Date(l.order.createdAt), zone)
          : "",
      at: entered(l.order?.createdAt),
    })),
    ...invoiceLines.map((l) => ({
      l,
      day: l.invoice?.issueDate ? stampDay(l.invoice.issueDate) : "",
      at: entered(l.invoice?.createdAt),
    })),
  ];
  const newer = (a: (typeof ranked)[number], b: (typeof ranked)[number]) =>
    a.day !== b.day ? a.day > b.day : a.at !== b.at ? a.at > b.at : a.l.id > b.l.id;
  const newest = new Map<string, (typeof ranked)[number]>();
  for (const r of ranked) {
    if (!r.l.productId) continue;
    const held = newest.get(r.l.productId);
    if (!held || newer(r, held)) newest.set(r.l.productId, r);
  }
  const items = [...newest.values()].map((r) => r.l);

  return Object.fromEntries(
    items
      .flatMap((item) => (item.productId ? [item] : []))
      .map((item) => [
        item.productId as string,
        {
          lastPrice: roundMoney(Number(item.unitPrice)),
          stickyPrice:
            item.priceType === PriceType.MANUAL ? roundMoney(Number(item.unitPrice)) : null,
          listPriceAtTime: roundMoney(Number(item.originalPrice)),
        },
      ]),
  );
}

/** The tenant's zone, read through the customer's tenant (UTC when it has none), so callers keep their shape. */
async function tenantZoneOf(db: PriceHistoryDb, customerId: string): Promise<string | null> {
  const customer = await db.customer.findFirst({
    where: { id: customerId },
    select: { tenantId: true },
  });
  if (!customer?.tenantId) return null;
  return (await resolveZone(db, { tenantId: customer.tenantId })).zone;
}
