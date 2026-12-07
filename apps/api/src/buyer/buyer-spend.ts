import { roundMoney } from "@routeflow/pricing";
import {
  addCalendarDays,
  calendarDayRange,
  calendarDateFromIso,
  startOfLocalDay,
  tenantTodayDay,
} from "../common/calendar-date";
import {
  ACCRUAL_CREDIT_NOTE_FILTER,
  ACCRUAL_REVENUE_STATUSES,
  EXTERNAL_REFUND_FILTER,
  EXCLUDE_OPENING_CREDIT_NOTES,
  EXCLUDE_OPENING_INVOICES,
} from "../common/invoiced-sales";

/**
 * SA-1211 A1.3 / SA-1217: what a buyer has SPENT, measured WITH TAX. The ONE definition, read by the portal's
 * analytics (`GET /buyer/analytics`) and the portal dashboard's spend strip:
 *
 *   spend = Σ invoice total − Σ credit-note amount − Σ external-refund Return.refundAmount
 *
 * This is the house revenue predicate (`common/invoiced-sales.ts`: ACCRUAL_REVENUE_STATUSES,
 * ACCRUAL_CREDIT_NOTE_FILTER, EXTERNAL_REFUND_FILTER), imported, never copied (L-167). It is NOT "net sales":
 * the sales reports are before tax, this is with tax, and the two are never compared.
 *
 * - Orders are never summed. An order that became an invoice is counted once, through the invoice.
 * - A refund returns the tax too, so the full `refundAmount` comes off. A credit-note-method return is
 *   already netted through its note, so only EXTERNAL_REFUND returns are read here (never twice).
 * - Days are the TENANT's days. `Invoice.issueDate` is already the tenant's calendar day; a credit note's
 *   `createdAt` and a return's `refundedAt` are real instants, read in the tenant's zone.
 * - The 30/90-day windows and each monthly row never go below $0.00 (owner, 2026-11-22). All-time is the
 *   true sum. A future-dated invoice counts in all-time only.
 */
const floorAtZero = (n: number): number => Math.max(0, n);

/** Orders that count as orders (Avg order value, the order count): not cancelled, not a draft. */
const COUNTED_ORDER_STATUSES = ["CANCELLED", "DRAFT"] as const;

/** The slice of the tenant-scoped client the spend readers use. Structural, like `ExposureDb`. */
export interface SpendTotalsDb {
  invoice: { aggregate(args: any): PromiseLike<any> };
  creditNote: { aggregate(args: any): PromiseLike<any> };
  return: { aggregate(args: any): PromiseLike<any> };
}
export interface SpendDb {
  invoice: SpendTotalsDb["invoice"] & { findMany(args: any): PromiseLike<any[]> };
  creditNote: SpendTotalsDb["creditNote"] & { findMany(args: any): PromiseLike<any[]> };
  return: SpendTotalsDb["return"] & { findMany(args: any): PromiseLike<any[]> };
  order: { aggregate(args: any): PromiseLike<any>; findMany(args: any): PromiseLike<any[]> };
}

export interface MonthlySpend {
  /** YYYY-MM in the tenant's zone. */
  month: string;
  spend: number;
  /** Orders placed that month (counted, never summed); the chart does not draw it. */
  orderCount: number;
}

const sumOf = (agg: any, field: string): number => Number(agg?._sum?.[field] ?? 0);

/** The tenant calendar day `days` before `now` (YYYY-MM-DD). */
export function tenantDayBefore(zone: string | null, days: number, now: Date = new Date()): string {
  const today = new Date(`${tenantTodayDay(zone, now)}T00:00:00.000Z`);
  return addCalendarDays(today, -days).toISOString().slice(0, 10);
}

/**
 * Spend from `sinceDay` (a tenant calendar day, inclusive) through today; all time when omitted.
 * Invoices are floored on the issue day, credit notes and refunds on the instant their day starts in the zone.
 * A window never goes below $0.00; the all-time figure is the true sum.
 */
export async function buyerSpendTotal(
  db: SpendTotalsDb,
  customerId: string,
  zone: string | null,
  sinceDay?: string,
  now: Date = new Date(),
): Promise<number> {
  const since = sinceDay ? startOfLocalDay(sinceDay, zone) : undefined;
  const [invoices, notes, refunds] = await Promise.all([
    db.invoice.aggregate({
      where: {
        customerId,
        status: ACCRUAL_REVENUE_STATUSES,
        ...EXCLUDE_OPENING_INVOICES,
        ...(sinceDay
          ? {
              // Half-open [sinceDay, tomorrow): an issueDate written with a time of day still counts on its day.
              issueDate: calendarDayRange(sinceDay, tenantTodayDay(zone, now)),
            }
          : {}),
      },
      _sum: { total: true },
    }),
    db.creditNote.aggregate({
      where: {
        customerId,
        ...ACCRUAL_CREDIT_NOTE_FILTER,
        ...EXCLUDE_OPENING_CREDIT_NOTES,
        ...(since ? { createdAt: { gte: since } } : {}),
      },
      _sum: { amount: true },
    }),
    db.return.aggregate({
      where: {
        customerId,
        ...EXTERNAL_REFUND_FILTER,
        ...(since ? { refundedAt: { gte: since } } : {}),
      },
      _sum: { refundAmount: true },
    }),
  ]);
  const spend = roundMoney(
    roundMoney(sumOf(invoices, "total")) -
      roundMoney(sumOf(notes, "amount")) -
      roundMoney(sumOf(refunds, "refundAmount")),
  );
  return sinceDay ? floorAtZero(spend) : spend;
}

/**
 * Everything `GET /buyer/analytics` says about spend and orders: the all-time spend, the last 12 months
 * (this month and the 11 before it, in the tenant's zone, oldest first) and the order-based figures.
 * "Avg order value" is order total over order count; it is never spend divided by anything.
 */
export async function buyerAnalyticsSpend(
  db: SpendDb,
  customerId: string,
  zone: string | null,
  now: Date = new Date(),
) {
  const [year, month] = tenantTodayDay(zone, now).split("-").map(Number);
  const first = new Date(Date.UTC(year, month - 1 - 11, 1));
  const sinceDay = first.toISOString().slice(0, 10);
  const sinceInstant = startOfLocalDay(sinceDay, zone);
  const thisMonth = tenantTodayDay(zone, now).slice(0, 7);
  const countedOrders = { customerId, status: { notIn: [...COUNTED_ORDER_STATUSES] } };

  const [totalSpend, invoices, notes, refunds, orders, orderTotals] = await Promise.all([
    buyerSpendTotal(db, customerId, zone),
    db.invoice.findMany({
      where: {
        customerId,
        status: ACCRUAL_REVENUE_STATUSES,
        ...EXCLUDE_OPENING_INVOICES,
        issueDate: { gte: new Date(`${sinceDay}T00:00:00.000Z`) },
      },
      select: { issueDate: true, total: true },
    }),
    db.creditNote.findMany({
      where: {
        customerId,
        ...ACCRUAL_CREDIT_NOTE_FILTER,
        ...EXCLUDE_OPENING_CREDIT_NOTES,
        createdAt: { gte: sinceInstant },
      },
      select: { createdAt: true, amount: true },
    }),
    db.return.findMany({
      where: { customerId, ...EXTERNAL_REFUND_FILTER, refundedAt: { gte: sinceInstant } },
      select: { refundedAt: true, refundAmount: true },
    }),
    db.order.findMany({
      where: { ...countedOrders, createdAt: { gte: sinceInstant } },
      select: { createdAt: true },
    }),
    db.order.aggregate({ where: countedOrders, _sum: { total: true }, _count: true }),
  ]);

  const months = new Map<string, { spend: number; orderCount: number }>();
  const bucket = (key: string) => {
    const hit = months.get(key) ?? { spend: 0, orderCount: 0 };
    months.set(key, hit);
    return hit;
  };
  for (const i of invoices) {
    const key = calendarDateFromIso(i.issueDate).slice(0, 7);
    if (key <= thisMonth) bucket(key).spend += Number(i.total); // a future month is never opened
  }
  for (const r of refunds)
    bucket(tenantTodayDay(zone, r.refundedAt).slice(0, 7)).spend -= Number(r.refundAmount);
  for (const n of notes)
    bucket(tenantTodayDay(zone, n.createdAt).slice(0, 7)).spend -= Number(n.amount);
  for (const o of orders) bucket(tenantTodayDay(zone, o.createdAt).slice(0, 7)).orderCount += 1;

  const monthlySpend: MonthlySpend[] = [...months.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([m, v]) => ({
      month: m,
      spend: floorAtZero(roundMoney(v.spend)),
      orderCount: v.orderCount,
    }));

  const totalOrders = Number(orderTotals?._count) || 0;
  const avgOrderValue = totalOrders > 0 ? roundMoney(sumOf(orderTotals, "total") / totalOrders) : 0;
  return { totalSpend, monthlySpend, totalOrders, avgOrderValue };
}
