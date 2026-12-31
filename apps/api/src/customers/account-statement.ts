import { InvoiceStatus } from "@prisma/client";
import { invoiceAllocationTarget, roundMoney, sortForAllocation } from "@routeflow/pricing";
import type {
  AccountStatement,
  AccountStatementCredit,
  AccountStatementInvoice,
  AccountStatementPayment,
  AccountStatementRefund,
} from "@routeflow/types";
import type { PrismaService } from "../prisma/prisma.service";
import {
  ADVANCE_METHOD,
  CONFIRMED_PAYMENT,
  CREDIT_NOTE_METHOD,
  collectedDateOf,
  splitConfirmed,
} from "../invoices/payment-predicates";
import { OPEN_INVOICE_STATUSES } from "../invoices/invoice-status-sets";
import { OPEN_BALANCE_INVOICE_WHERE } from "./open-balance-basis";
import { classifyInvoiceBalance } from "../invoices/invoice-balance-classify";
import { toCollectState } from "../invoices/to-collect";
import { isInternalEmail } from "../common/internal-email";
import {
  addCalendarDays,
  calendarDateFromIso,
  daysLateOn,
  overdueCutoff,
  startOfCalendarDay,
  startOfLocalDay,
  tenantTodayDay,
  collectedDayOf,
} from "../common/calendar-date";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { statementOutstandingAmount, statementOverdueAmount } from "./customer-statement";
import {
  advanceRemaining,
  creditNoteRemaining,
  loadAdvanceSpendability,
  sumAvailableCredit,
} from "./available-credit";
import { paidPayoutsInWindow } from "../refunds/refund-reader";

/**
 * SA-1078 (W-1096) PR-1: the customer account statement read. One function over Prisma-by-parameter (like the
 * other statement builders), so the PDF service can call it later with no module cycle. Every figure is the
 * server's, in cents; the screens never add, net or clamp. The open balance and the overdue figure come from the
 * same helpers as `outstandingAmount` / `overdueAmount` on the older statements, so they can never disagree.
 *
 * Nothing here is capped except the payments list: the open invoices and the credits are the customer's whole
 * open set (REG-B110), so the total always covers every row.
 */

/** Payments older than this many calendar days (tenant zone) are not listed. Day 30 is in, day 31 is out. */
export const STATEMENT_RECENT_DAYS = 30;
/** The payments list is cut here, newest first; `recentPaymentsTruncated` says when rows were left out. */
export const STATEMENT_RECENT_PAYMENTS = 50;

/** The customer a statement reads. `tenantId` is required so a caller that forgets it fails the type check (R-3328). */
export type StatementCustomer = {
  id: string;
  businessName: string;
  tenantId: string | null;
  email?: string | null;
  customerNumber?: string | null;
};

/** Local midnight of the tenant's day 30 back, as a real instant, so the window holds across a clock change. */
const statementSince = (now: Date, zone: string | null): Date =>
  startOfLocalDay(
    calendarDateFromIso(addCalendarDays(startOfCalendarDay(now, zone), -STATEMENT_RECENT_DAYS)),
    zone,
  );

/** PR5 (owner Q4): one line per PAID refund of this customer in the 30-day window, in the tenant's day, no staff name. */
export async function recentRefundsOf(
  prisma: PrismaService,
  customer: StatementCustomer,
  now: Date,
  zone: string | null,
): Promise<AccountStatementRefund[]> {
  if (!customer.tenantId) return [];
  const rows = await paidPayoutsInWindow(prisma.forTenant(), customer.tenantId, {
    from: statementSince(now, zone),
    to: new Date(now.getTime() + 1),
    customerId: customer.id,
  });
  return rows.map((r) => ({
    date: tenantTodayDay(zone, r.refundedAt),
    amount: roundMoney(Number(r.amount)),
    tender: r.tender,
    reference: r.reference,
  }));
}

const isoOf = (d: Date | string): string => (d instanceof Date ? d : new Date(d)).toISOString();

/**
 * `staff` adds `emailOnFile` and each invoice's `toCollect`; the buyer's own view leaves both keys out.
 * The caller resolves the customer first (staff: `findCustomerOrThrow`, 404 on another tenant's id).
 */
export async function buildAccountStatement(
  prisma: PrismaService,
  customer: StatementCustomer,
  opts: { staff: boolean; now?: Date },
): Promise<AccountStatement> {
  // One clock per statement: asOf, daysLate, overdue, openBalance and the window all read this instant (A-3).
  const now = opts.now ?? new Date();
  const zone = await tenantTimeZone(prisma);
  const tenantDay = tenantTodayDay(zone, now);
  const since = statementSince(now, zone);

  const [invoices, creditNotes, advances, payments] = await Promise.all([
    prisma.forTenant().invoice.findMany({
      // PAID, VOID and WRITTEN_OFF are never receivable; a DRAFT is only on a post-delivery order (SA-1164 21:13Z).
      where: { customerId: customer.id, ...OPEN_BALANCE_INVOICE_WHERE },
      orderBy: [{ issueDate: "asc" }, { createdAt: "asc" }],
      select: {
        id: true,
        invoiceNumber: true,
        total: true,
        status: true,
        issueDate: true,
        dueDate: true,
        createdAt: true,
        expectedPaymentMethod: true,
        payments: { select: { amount: true, status: true, method: true } },
      },
    }),
    prisma.forTenant().creditNote.findMany({
      where: { customerId: customer.id, status: { not: "VOID" } },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        creditNoteNumber: true,
        amount: true,
        amountUsed: true,
        reason: true,
        createdAt: true,
        expiresAt: true,
      },
    }),
    prisma.forTenant().advancePayment.findMany({
      where: { customerId: customer.id, balance: { gt: 0 } },
      orderBy: { receivedAt: "asc" },
      // `notes` is a staff form field and never reaches a customer's statement (A-3).
      select: { id: true, balance: true, reference: true, receivedAt: true, sourcePaymentId: true },
    }),
    // Confirmed money on any invoice of this customer, dated by when it was collected (`settledAt ?? paidAt`).
    // The window is applied here; the newest-first order and the cap in code, because that date is a coalesce.
    prisma.forTenant().invoicePayment.findMany({
      where: {
        ...CONFIRMED_PAYMENT,
        invoice: { customerId: customer.id },
        OR: [{ settledAt: { gte: since } }, { settledAt: null, paidAt: { gte: since } }],
      },
      select: {
        amount: true,
        method: true,
        reference: true,
        paidAt: true,
        settledAt: true,
        invoice: { select: { invoiceNumber: true } },
      },
    }),
  ]);

  // PR5 (owner Q4): one line per PAID refund in the same 30-day window, dated in the tenant zone. A payout leaves the credit
  // (creditAvailable above already nets it) and never the receivable, so no balance figure moves.
  const recentRefunds = await recentRefundsOf(prisma, customer, now, zone);

  const cutoff = overdueCutoff(now, zone);
  const openBalance = statementOutstandingAmount(invoices, zone, now);
  const overdue = statementOverdueAmount(invoices, zone, now);

  // W-1503 A5-tail: rows list in the ONE allocation order (issue date, created, number, id by code unit), the order a
  // payment fills in. The DB's orderBy leaves ties to the planner, and a DB string sort follows collation, not code units.
  // The balance plays no part in the order, so the adapter gets 0 rather than a figure computed before its classify.
  const byId = new Map(invoices.map((i) => [i.id, i]));
  const ordered = sortForAllocation(
    invoices.map((i) => invoiceAllocationTarget({ ...i, balanceDue: 0 })),
  ).map((t) => byId.get(t.id)!);

  const openInvoices: AccountStatementInvoice[] = [];
  let waitingToClear = 0;
  for (const inv of ordered) {
    for (const p of inv.payments) if (p.status === "PENDING") waitingToClear += Number(p.amount);
    // The where above already left only the receivable DRAFTs (post-delivery order) in; every other status is an open one.
    if (
      inv.status !== InvoiceStatus.DRAFT &&
      !(OPEN_INVOICE_STATUSES as readonly string[]).includes(inv.status)
    )
      continue;
    const { balanceDue } = classifyInvoiceBalance(inv, cutoff);
    if (balanceDue <= 0) continue;
    const split = splitConfirmed(inv.payments);
    openInvoices.push({
      id: inv.id,
      invoiceNumber: inv.invoiceNumber,
      issueDate: isoOf(inv.issueDate),
      dueDate: inv.dueDate ? isoOf(inv.dueDate) : null,
      total: roundMoney(Number(inv.total)),
      paid: roundMoney(split.cash),
      credit: roundMoney(split.creditApplied + split.advanceApplied),
      unpaid: balanceDue,
      // SA-1164 D3e: a bill that was never sent cannot be late; the row says "Not sent yet" and no days-late text
      daysLate: inv.status === InvoiceStatus.DRAFT ? 0 : daysLateOn(tenantDay, inv.dueDate),
      ...(inv.status === InvoiceStatus.DRAFT ? { notSentYet: true } : {}),
      ...(opts.staff ? { toCollect: toCollectState(inv) } : {}),
    });
  }

  // The wallet rule of the older statements: open, non-expired notes with something left, plus advances with a balance.
  const credits: AccountStatementCredit[] = [];
  for (const c of creditNotes) {
    const remaining = creditNoteRemaining(c, now);
    if (remaining === 0) continue;
    credits.push({
      kind: "CREDIT_NOTE",
      id: c.id,
      number: c.creditNoteNumber,
      date: tenantTodayDay(zone, c.createdAt),
      reason: c.reason ?? null,
      remaining,
      expiresAt: c.expiresAt ? isoOf(c.expiresAt) : null,
    });
  }
  // B839: an advance whose source payment is not PAID (DRAFT, PENDING, VOID) is not credit, on the list or the total.
  const { spendable, statuses: sourceStatuses } = await loadAdvanceSpendability(
    prisma.forTenant(),
    advances,
  );
  const spendableAdvances = advances.filter((a: any) => spendable(a));
  for (const a of spendableAdvances) {
    const remaining = advanceRemaining(a);
    if (remaining === 0) continue;
    credits.push({
      kind: "ADVANCE",
      id: a.id,
      // F8: a buyer never sees the staff-typed reference; the sheet and the PDF print the label instead.
      number: opts.staff ? (a.reference ?? null) : null,
      ...(opts.staff ? {} : { label: "Credit from payment" }),
      date: collectedDayOf(a.receivedAt, zone),
      reason: null,
      remaining,
      expiresAt: null,
    });
  }
  // SA-1208 D7: the total is the helper's, over the same rows the list shows, so the rows always add up to it.
  const creditAvailable = sumAvailableCredit({
    notes: creditNotes,
    advances: spendableAdvances,
    sourceStatuses,
    now,
  }).total;

  const dated = payments
    .map((p) => ({ p, at: new Date(collectedDateOf(p) as Date) }))
    .sort((a, b) => b.at.getTime() - a.at.getTime());
  const recentPayments: AccountStatementPayment[] = dated
    .slice(0, STATEMENT_RECENT_PAYMENTS)
    .map(({ p, at }) => ({
      date: collectedDayOf(at, zone),
      // A credit-note or advance application reduces the invoice like money but is not a new payment.
      kind:
        p.method === CREDIT_NOTE_METHOD || p.method === ADVANCE_METHOD
          ? ("CREDIT" as const)
          : ("PAYMENT" as const),
      method: p.method,
      reference: p.reference ?? null,
      invoiceNumber: p.invoice.invoiceNumber,
      amount: roundMoney(Number(p.amount)),
    }));

  return {
    asOf: tenantDay,
    customer: {
      id: customer.id,
      businessName: customer.businessName,
      ...(customer.customerNumber ? { customerNumber: customer.customerNumber } : {}),
    },
    ...(opts.staff
      ? { emailOnFile: isInternalEmail(customer.email) ? null : (customer.email ?? null) }
      : {}),
    openBalance,
    overdue,
    creditAvailable,
    afterCredit: Math.max(0, roundMoney(openBalance - creditAvailable)),
    waitingToClear: roundMoney(waitingToClear),
    openInvoices,
    recentPayments,
    recentPaymentsTruncated: dated.length > STATEMENT_RECENT_PAYMENTS,
    recentRefunds,
    credits,
  };
}
