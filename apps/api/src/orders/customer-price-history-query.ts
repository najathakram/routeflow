import { OrderStatus, PriceType } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { collectedDayOf } from "../common/calendar-date";
import { REAL_INVOICE_STATUSES } from "../common/invoiced-sales";
import { resolveZone } from "../common/tenant-time-zone";
import type { HistoryExclusion } from "../customers/price-history-exclusion";
import type { PrismaService } from "../prisma/prisma.service";
import { pricedAtOf, type PricedLine } from "./priced-at";

/** A tenant-scoped Prisma client: what `prisma.forTenant()` returns. */
export type PriceHistoryDb = ReturnType<PrismaService["forTenant"]>;

export type CustomerPriceHistory = Record<
  string,
  {
    lastPrice: number;
    stickyPrice: number | null;
    listPriceAtTime: number;
    /** W-1870: the tenant-zone day the winning sale ranks on (YYYY-MM-DD), from the same row as `lastPrice`; null when it has no usable date. */
    lastDay: string | null;
    /** W-1870: the winning row's pack snapshot (`unitsPerBox`); null for a pre-snapshot or loose row. */
    lastUnitsPerBox: number | null;
  }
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
  /** W-1870: the invoice being edited (and its order) is not its own memory. The order-create booking passes nothing. */
  exclusion?: HistoryExclusion,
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
    unitsPerBox: true,
    pricedAt: true,
    createdAt: true,
    product: { select: { unitsPerBox: true } },
  } as const;
  const order = { select: { orderDate: true, createdAt: true } } as const;
  // Which sale is the newest is settled by ONE comparator below, on the tenant's sale DAY. A read ordered by a raw date
  // column cannot do that (an invoice's `issueDate` is a day stamp OR a real instant, an order's `orderDate` may be null or
  // dated ahead), so each source is read in two steps:
  //  1. the line entered last per product (distinct on the entry time, which no day rule can outrank by more than the
  //     entry day itself): it tells where the winner can be, since a sale ranks on min(sale day, entry day) and so never
  //     above the day it was entered;
  //  2. every line of that product entered since the day before that line's rank, so the candidates are a few recent lines
  //     per product, not the whole history.
  const orderOf = (l: { order?: { orderDate: Date | null; createdAt: Date } | null }) => ({
    sale: l.order ? (l.order.orderDate ?? l.order.createdAt) : null,
    entered: l.order?.createdAt ?? null,
  });
  const invoiceOf = (l: { invoice?: { issueDate: Date; createdAt: Date } | null }) => ({
    sale: l.invoice?.issueDate ?? null,
    entered: l.invoice?.createdAt ?? null,
  });
  const orderParent = {
    customerId,
    customer: notWalkIn,
    status: { notIn: [OrderStatus.CANCELLED] },
    ...(exclusion?.orderIds.length ? { id: { notIn: exclusion.orderIds } } : {}),
  };
  // the real-sale status set the line readers use: no DRAFT, VOID or WRITTEN_OFF invoice sets a price
  const invoiceParent = {
    customerId,
    customer: notWalkIn,
    orderId: null,
    status: REAL_INVOICE_STATUSES,
    ...(exclusion?.invoiceIds.length ? { id: { notIn: exclusion.invoiceIds } } : {}),
  };
  const [lastOrders, lastInvoices, zone] = await Promise.all([
    db.orderItem.findMany({
      where: { order: orderParent, ...line },
      orderBy: [{ order: { createdAt: "desc" } }, { id: "desc" }],
      distinct: ["productId"],
      select: { ...select, order },
    }),
    db.invoiceItem.findMany({
      where: { invoice: invoiceParent, ...line },
      orderBy: [{ invoice: { createdAt: "desc" } }, { id: "desc" }],
      distinct: ["productId"],
      select: { ...select, invoice: { select: { issueDate: true, createdAt: true } } },
    }),
    tenantZoneOf(db, customerId),
  ]);
  // the earliest entry time that can still hold the winner for this line's product: the day before its rank day, in UTC
  const since = (sale: Date | null, entered: Date | null): Date | null => {
    const day = rankDay(sale, entered, zone);
    return day ? new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000) : null;
  };
  const windowOf = <T extends { productId: string | null }>(
    firsts: T[],
    at: (l: T) => Date | null,
  ) =>
    firsts.flatMap((l) => {
      const from = l.productId ? at(l) : null;
      return from ? [{ productId: l.productId as string, from }] : [];
    });
  const orderWindows = windowOf(lastOrders, (l) => {
    const o = orderOf(l);
    return since(o.sale, o.entered);
  });
  const invoiceWindows = windowOf(lastInvoices, (l) => {
    const v = invoiceOf(l);
    return since(v.sale, v.entered);
  });
  const [orderLines, invoiceLines] = await Promise.all([
    orderWindows.length
      ? db.orderItem.findMany({
          where: {
            order: orderParent,
            ...line,
            OR: orderWindows.map((w) => ({
              productId: w.productId,
              order: { createdAt: { gte: w.from } },
            })),
          },
          select: { ...select, order },
        })
      : [],
    invoiceWindows.length
      ? db.invoiceItem.findMany({
          where: {
            invoice: invoiceParent,
            ...line,
            OR: invoiceWindows.map((w) => ({
              productId: w.productId,
              invoice: { createdAt: { gte: w.from } },
            })),
          },
          select: { ...select, invoice: { select: { issueDate: true, createdAt: true } } },
        })
      : [],
  ]);
  const ranked = [
    // the lines read first are candidates themselves (the second read holds them again; a repeat never changes the winner)
    ...[...lastOrders, ...orderLines].map((l) => ({ l, ...orderOf(l) })),
    ...[...lastInvoices, ...invoiceLines].map((l) => ({ l, ...invoiceOf(l) })),
  ].map((r) => ({
    l: r.l,
    day: rankDay(r.sale, r.entered, zone) ?? "",
    at: r.entered ? r.entered.getTime() : 0,
  }));
  // the newest sale wins; two on one rank day: the one entered later, then (W-4007) a line that isn't free, then one that
  // stores no other box than today's, then the later price, then the higher line id. Never `updatedAt`.
  const oldBox = ({ unitsPerBox, product }: (typeof ranked)[number]["l"]) =>
    unitsPerBox != null && unitsPerBox !== product?.unitsPerBox;
  const newer = (a: (typeof ranked)[number], b: (typeof ranked)[number]) => {
    const [was, now] = [pricedAtOf(b.l)?.getTime() ?? 0, pricedAtOf(a.l)?.getTime() ?? 0];
    if (a.day !== b.day) return a.day > b.day;
    if (a.at !== b.at) return a.at > b.at;
    if (!Number(a.l.unitPrice) !== !Number(b.l.unitPrice)) return !Number(b.l.unitPrice);
    if (oldBox(a.l) !== oldBox(b.l)) return oldBox(b.l);
    return now !== was ? now > was : a.l.id > b.l.id;
  };
  const newest = new Map<string, (typeof ranked)[number]>();
  for (const r of ranked) {
    if (!r.l.productId) continue;
    const held = newest.get(r.l.productId);
    if (!held || newer(r, held)) newest.set(r.l.productId, r);
  }

  const packs = await packsOfPrices(
    db,
    [...newest.values()].map((r) => r.l),
  );
  return Object.fromEntries(
    [...newest.values()].flatMap(({ l: item, day }) =>
      // STANDARD: a line put back to its list price (W-3621). It ends an older price and gives none itself.
      item.productId && item.priceType !== PriceType.STANDARD
        ? [
            [
              item.productId,
              {
                lastPrice: roundMoney(Number(item.unitPrice)),
                stickyPrice:
                  item.priceType === PriceType.MANUAL ? roundMoney(Number(item.unitPrice)) : null,
                listPriceAtTime: roundMoney(Number(item.originalPrice)),
                lastDay: day || null,
                lastUnitsPerBox: packs.get(item.productId) ?? null,
              },
            ] as const,
          ]
        : [],
    ),
  );
}

/** usedAt: the newest price time on a line that stored `to` already; null: none did; not there: not known. list: the new box's price. */
type SizeMeta = { from: number; to: number; usedAt?: string | null; list?: number };
type SizeChange = { action: string; createdAt: Date; meta: SizeMeta };
const { PRODUCT_PRICES_PER_PIECE, PRODUCT_BOX_SIZE_CHANGED } = AUDIT_ACTIONS;

/**
 * W-3965: the box a line's price was for, by the product's size changes, oldest first. A whole box stores none, so 12.60 for 24
 * would outlive a change to 12 whose prices were "for one piece" (6.00). What the changes can't prove stays as stored.
 */
export function boxOfPrice(l: PricedLine, changes: SizeChange[]): number | null {
  const [own, made, at] = [l.unitsPerBox ?? null, l.createdAt!, pricedAtOf(l)!];
  const last = changes.at(-1)?.meta;
  const later = changes.filter((c) => c.createdAt > at);
  // the box this line stores came later than its price: when the product got that size, no line that stored it had a price as new
  const came = later.filter((c) => c.meta.to === own && at > new Date(c.meta.usedAt!)).at(-1);
  // another stored box than today's ends the price anyway (W-1871)
  if (!last || (own != null && !came)) return own;
  const before = changes.filter((c) => c.createdAt <= at && (at < made || c.createdAt > made));
  // "for a box" takes the price along, unless the line stores its box by then; "for one piece" leaves it with its box
  const follow = (box: number, { action, meta, createdAt }: SizeChange) =>
    action === PRODUCT_BOX_SIZE_CHANGED &&
    meta.from === box &&
    !(box === own && createdAt > came!.createdAt)
      ? meta.to
      : box;
  // made (a copy: perhaps made) while the product had no box: loose pieces, unless a change since was "for a box", or the
  // price is nearer the box's list than one piece's: 12.60 typed where a box of 24 is 12.00
  const list = before.reduce<unknown>((was, c) => c.meta.list ?? was, l.originalPrice);
  const loose =
    (at < made ? before : before.slice(0, 1)).some((c) => c.meta.from === 1) &&
    before.reduce(follow, 1) === 1 &&
    Number(l.unitPrice) ** 2 * before.at(-1)!.meta.to <= Number(list) ** 2;
  const pieces = loose && own == null && at >= made;
  const start = pieces ? 1 : later[0]?.meta.from;
  if (start === undefined || (loose && later.reduce(follow, 1) === last.to)) return own;
  const box = later.reduce(follow, start);
  return own == null && box === last.to ? own : box;
}

/** The box each line's price was for, by product. */
async function packsOfPrices(db: PriceHistoryDb, lines: PricedLine[]) {
  const action = { in: [PRODUCT_PRICES_PER_PIECE, PRODUCT_BOX_SIZE_CHANGED] };
  const entityId = { in: lines.map((l) => l.productId as string) };
  if (!lines.length) return new Map<string, number | null>();
  // a client without the model (a test double) has no changes; production always has it
  const rows = await db.auditLog?.findMany({
    where: { entityType: "Product", entityId, action },
    orderBy: { createdAt: "asc" },
    select: { entityId: true, action: true, createdAt: true, meta: true },
  });
  const changesOf = (id: unknown) =>
    (rows ?? []).filter((c) => c.entityId === id) as unknown as SizeChange[];
  return new Map(lines.map((l) => [l.productId, boxOfPrice(l, changesOf(l.productId))]));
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

/**
 * The day a sale ranks on: the earlier of its sale day (an order's `orderDate`, else its entry; an invoice's `issueDate`)
 * and the day it was entered, both read as the tenant's day by `collectedDayOf` (a stamp at 00:00:00.000Z keeps its
 * literal date, any other instant takes the tenant-local day, so an invoice converted from an estimate, which stores a real
 * instant, lands on the day it was made, W-1803). A price is agreed when it is entered, so a sale dated ahead never pins
 * the remembered price before the day it was entered. Null when there is no usable date.
 */
function rankDay(sale: Date | null, entered: Date | null, zone: string | null): string | null {
  const days = [sale, entered].flatMap((d) =>
    d instanceof Date && !Number.isNaN(d.getTime()) ? [collectedDayOf(d, zone)] : [],
  );
  return days.length ? days.reduce((a, b) => (a < b ? a : b)) : null;
}
