import { InvoiceStatus, OrderStatus, PriceType } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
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
 * n3 (owner ruling 12-01, lead 7328399827): a line on a PLAIN invoice (no order behind it; not VOID, not DRAFT) is a paid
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
    productId: true,
    unitPrice: true,
    originalPrice: true,
    priceType: true,
    updatedAt: true,
  } as const;
  // Order side: ONE newest line per product, picked by SALE date, never by `updatedAt` (billing or delivery bumps an old
  // line). Prisma cannot order a null `orderDate` by its `createdAt` fallback, so the dated and the undated orders are two
  // reads (each distinct per product, so at most two rows a product) and the newer sale is settled below.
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
      orderBy: dated
        ? [{ order: { orderDate: "desc" } }, { updatedAt: "desc" }]
        : [{ order: { createdAt: "desc" } }, { updatedAt: "desc" }],
      distinct: ["productId"],
      select: { ...select, order: { select: { orderDate: true, createdAt: true } } },
    });
  const [datedOrderLines, undatedOrderLines, invoiceLines] = await Promise.all([
    orderLinesOf(true),
    orderLinesOf(false),
    db.invoiceItem.findMany({
      where: {
        invoice: {
          customerId,
          customer: notWalkIn,
          orderId: null,
          // a VOID invoice was never a sale, and a DRAFT has not been issued (paid) yet
          status: { notIn: [InvoiceStatus.VOID, InvoiceStatus.DRAFT] },
        },
        ...line,
      },
      // the newest SALE among plain invoices (its business date), then the newest save
      orderBy: [{ invoice: { issueDate: "desc" } }, { updatedAt: "desc" }],
      distinct: ["productId"],
      select: { ...select, invoice: { select: { issueDate: true } } },
    }),
  ]);
  // Across the two tables the newest SALE wins: the order's business date (else its entry time) against the invoice's
  // issue date, never `updatedAt` alone, which billing, delivery or a notes edit bumps on an old line. A tie is settled
  // by the newest save. (An unreadable date counts as oldest.)
  const at = (d: Date | string | null | undefined) => (d == null ? 0 : new Date(d).getTime() || 0);
  const ranked = [
    ...[...datedOrderLines, ...undatedOrderLines].map((l) => ({
      l,
      sale: at(l.order?.orderDate ?? l.order?.createdAt),
      saved: at(l.updatedAt),
    })),
    ...invoiceLines.map((l) => ({ l, sale: at(l.invoice?.issueDate), saved: at(l.updatedAt) })),
  ];
  const newest = new Map<string, (typeof ranked)[number]>();
  for (const r of ranked) {
    if (!r.l.productId) continue;
    const held = newest.get(r.l.productId);
    if (!held || r.sale > held.sale || (r.sale === held.sale && r.saved > held.saved))
      newest.set(r.l.productId, r);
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
