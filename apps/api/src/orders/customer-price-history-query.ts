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
 * A customer's remembered per-product price (the "sticky" price): the most recently saved non-promo, non-unit-aware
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
 * n3 (owner ruling 12-01, lead 7328399827): a line on a PLAIN invoice (no order behind it, not VOID) is a saved price too,
 * under the same filters, and the newest saved line across orders and plain invoices wins. A line billed FROM an order is
 * never read twice: only invoices with no `orderId` are read, so the order line alone counts for it.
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
  const [orderLines, invoiceLines] = await Promise.all([
    db.orderItem.findMany({
      where: {
        order: { customerId, customer: notWalkIn, status: { notIn: [OrderStatus.CANCELLED] } },
        ...line,
      },
      // Order by updatedAt so the MOST RECENTLY SAVED override wins (per table here, across both below).
      orderBy: { updatedAt: "desc" },
      distinct: ["productId"],
      select,
    }),
    db.invoiceItem.findMany({
      where: {
        invoice: {
          customerId,
          customer: notWalkIn,
          orderId: null,
          status: { not: InvoiceStatus.VOID },
        },
        ...line,
      },
      orderBy: { updatedAt: "desc" },
      distinct: ["productId"],
      select,
    }),
  ]);
  const newest = new Map<string, (typeof orderLines)[number]>();
  for (const item of [...orderLines, ...invoiceLines]) {
    if (!item.productId) continue;
    const held = newest.get(item.productId);
    if (!held || item.updatedAt.valueOf() > held.updatedAt.valueOf())
      newest.set(item.productId, item);
  }
  const items = [...newest.values()];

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
