import { NotFoundException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import type { ActivityInvoiceInput } from "./statement-activity";
import { nextDay } from "./statement-window";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import type { PrismaService } from "../prisma/prisma.service";
import {
  CONFIRMED_PAYMENT,
  RECEIVED_METHOD_FILTER,
  sumConfirmed,
} from "../invoices/payment-predicates";
import { LIFETIME_INVOICED_EXCLUDED, OPEN_INVOICE_STATUSES } from "../invoices/invoice-status-sets";
import { OPEN_BALANCE_INVOICE_WHERE, RECEIVABLE_DRAFT_WHERE } from "./open-balance-basis";
import { sweepableCredits } from "../credit-notes/auto-apply-candidates";
import {
  judgedExposure,
  loadCreditExposure,
  OPEN_ORDER_STATUSES,
} from "../invoices/credit-exposure";
import {
  classifyInvoiceBalance,
  type ClassifiableInvoice,
} from "../invoices/invoice-balance-classify";
import { overdueCutoff, tenantTodayDay } from "../common/calendar-date";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { toCollectSummary } from "../invoices/to-collect";
import { statementDueSoon } from "./statement-due-soon";
import {
  creditNoteRemaining,
  loadAdvanceSpendability,
  loadAvailableCredit,
} from "./available-credit";

/** SA-1214: the buyer's credit list is capped at this many rows (newest first); a longer list says so. */
export const BUYER_CREDIT_ITEMS_CAP = 50;

/**
 * The customer statement builds, moved verbatim out of `CustomersService` (size-ratchet headroom, no
 * behaviour change): the buyer's own statement (`getMyStatement`) and the operator's
 * (`getStatementForOperator`). Both take the Prisma service by parameter and read through
 * `prisma.forTenant()` exactly as the service methods did; the service methods keep their public
 * signatures and delegate here (the operator route resolves the customer first, in the service).
 */

/**
 * SA-1078 PR-1: the statement's outstanding figure = Σ the clamped balance of every open invoice
 * (`classifyInvoiceBalance`), so an overpaid invoice adds 0 and never nets down the others. The ONE total:
 * both builders and the account statement read it (account-statement.ts), so the rows always add up to it.
 * SA-1164 22:05Z: the caller passes the open-balance set; this sums, it does not select.
 */
export function statementOutstandingAmount(
  open: ReadonlyArray<ClassifiableInvoice>,
  timeZone: string | null,
  now: Date = new Date(),
): number {
  const cutoff = overdueCutoff(now, timeZone);
  return open.reduce(
    (acc, inv) => roundMoney(acc + classifyInvoiceBalance(inv, cutoff).balanceDue),
    0,
  );
}

/**
 * Row 309 (SA-770 "one predicate"): the statement's overdue figure = Σ the POSITIVE balance of every open
 * invoice the one classifier calls overdue: a balance is due AND the due DAY has ended in the statement's
 * own tenant zone (RF-202: an invoice due today is NOT overdue; UTC when the tenant has no zone). The zone
 * is resolved ONCE per statement by the caller. Each contribution is the classifier's
 * clamped balance (max(0, roundMoney(total - confirmed))), so an overpaid open invoice adds 0.
 */
export function statementOverdueAmount(
  open: ReadonlyArray<ClassifiableInvoice>,
  timeZone: string | null,
  now: Date = new Date(),
): number {
  const cutoff = overdueCutoff(now, timeZone);
  let sum = 0;
  for (const inv of open) {
    const { balanceDue, isOverdue } = classifyInvoiceBalance(inv, cutoff);
    if (isOverdue) sum += balanceDue;
  }
  return roundMoney(sum);
}

/** The buyer's own statement: outstanding / overdue / credit / lifetime figures + the capped ledger. */
export async function buildMyStatement(prisma: PrismaService, user: JwtPayload) {
  const customer = await prisma.forTenant().customer.findFirst({ where: { userId: user.sub } });
  if (!customer) throw new NotFoundException("Customer profile not found");

  const INVOICE_SELECT = {
    id: true,
    invoiceNumber: true,
    total: true,
    status: true,
    dueDate: true,
    createdAt: true,
    payments: { select: { amount: true, status: true } },
  } as const;
  const CREDIT_NOTE_SELECT = {
    id: true,
    creditNoteNumber: true,
    amount: true,
    status: true,
    createdAt: true,
    amountUsed: true,
    expiresAt: true,
  } as const;
  // REG-B110: the LEDGER caps below are for the transactions DISPLAY only —
  // the money figures (outstanding/overdue/availableCredit) are computed
  // from the separate, uncapped OPEN-set reads further down, never from a
  // take-capped page.
  const LEDGER_INVOICE_CAP = 50;
  const LEDGER_CREDIT_NOTE_CAP = 50;

  const now = new Date();
  const [
    openInvoices,
    ledgerInvoicesRaw,
    ledgerCreditNotesRaw,
    lifetimeInvoicedAgg,
    lifetimeReceivedAgg,
    walletCredit,
  ] = await Promise.all([
    prisma.forTenant().invoice.findMany({
      // The ONE open-balance basis (SA-1164 22:05Z): settled/dead/forgiven out, an unsent DRAFT in only on a post-delivery order.
      where: { customerId: customer.id, ...OPEN_BALANCE_INVOICE_WHERE },
      select: INVOICE_SELECT,
    }),
    prisma.forTenant().invoice.findMany({
      where: { customerId: customer.id },
      orderBy: { createdAt: "desc" },
      take: LEDGER_INVOICE_CAP + 1,
      select: INVOICE_SELECT,
    }),
    prisma.forTenant().creditNote.findMany({
      where: { customerId: customer.id },
      orderBy: { createdAt: "desc" },
      take: LEDGER_CREDIT_NOTE_CAP + 1,
      select: CREDIT_NOTE_SELECT,
    }),
    // M1 — lifetime "Invoiced Amount" / "Amount Received", summed by the
    // DATABASE over the buyer's whole history (never a reduce over the
    // take-capped ledger below, which under-reports past one page).
    prisma.forTenant().invoice.aggregate({
      _sum: { total: true },
      // DRAFT was never issued and VOID was cancelled — neither was billed.
      where: { customerId: customer.id, status: { notIn: LIFETIME_INVOICED_EXCLUDED } },
    }),
    prisma.forTenant().invoicePayment.aggregate({
      _sum: { amount: true },
      // B421: feeds `lifetimeReceived` below — "money genuinely received",
      // so CREDIT_NOTE is excluded (never cash) but ADVANCE stays (an
      // advance application is the only place that already-real cash is
      // ever recorded — see RECEIVED_METHOD_FILTER's own doc).
      where: {
        ...CONFIRMED_PAYMENT,
        method: RECEIVED_METHOD_FILTER,
        invoice: { customerId: customer.id },
      },
    }),
    // SA-1208 D7: open notes plus advances, the one available-credit read (uncapped, this customer only).
    loadAvailableCredit(prisma.forTenant(), customer.id, now),
  ]);

  // Each ledger read asks for one row MORE than its cap; a read that comes
  // back over the cap is the proof that rows were left behind. The extra row
  // is sliced off before the ledger is built.
  const invoicesTruncated = ledgerInvoicesRaw.length > LEDGER_INVOICE_CAP;
  const creditNotesTruncated = ledgerCreditNotesRaw.length > LEDGER_CREDIT_NOTE_CAP;
  const ledgerInvoices = ledgerInvoicesRaw.slice(0, LEDGER_INVOICE_CAP);
  const ledgerCreditNotes = ledgerCreditNotesRaw.slice(0, LEDGER_CREDIT_NOTE_CAP);

  // CONFIRMED (PAID) basis — a DRAFT (unconfirmed) payment must never count
  // as paid (F03/sumConfirmed); VOID (e.g. a bounced check, P5-12) already
  // doesn't. B421: `amountPaid` here is NEVER returned to the client — it
  // only feeds `total - amountPaid` (outstanding/runningBalance below), so
  // it deliberately stays the FULL confirmed total (sumConfirmed, not
  // splitConfirmed's cash-only figure): a credit note or advance genuinely
  // reduces what's outstanding on this invoice, same basis as
  // invoices.service.ts's own balanceDue.
  const withPaid = <T extends { payments: { amount: unknown; status: string }[] }>(rows: T[]) =>
    rows.map((i) => ({ ...i, amountPaid: sumConfirmed(i.payments) }));

  const openInvoicesWithPaid = withPaid(openInvoices);
  const ledgerInvoicesWithPaid = withPaid(ledgerInvoices);

  // H2: every money figure this statement returns is rounded to cents.
  // SA-1078 PR-1: the total is the sum of each invoice's CLAMPED balance (`statementOutstandingAmount`), never
  // `total - paid` summed raw, which netted an overpaid invoice against the others.
  const statementZone = await tenantTimeZone(prisma);
  const outstanding = statementOutstandingAmount(openInvoicesWithPaid, statementZone);

  const overdue = statementOverdueAmount(openInvoicesWithPaid, statementZone);

  // SA-1208 D7: P5-13's wallet (open note remainders) PLUS advance balances, from available-credit.ts only.
  const availableCredit = walletCredit.total;

  // True whenever the transactions ledger below is a partial view of the
  // customer's full history (the ledger reads ALL statuses, capped) —
  // derived from the ledger read itself, never from the open-set size.
  // Read by the customer statement ledgers on web and mobile, which render a
  // partial-view line above the ledger when it is true and nothing when it is
  // false (LedgerTruncationNote on web, the mobile statement screen's line).
  const transactionsTruncated = invoicesTruncated || creditNotesTruncated;

  // Aggregate over an empty set returns a NULL sum — `?? 0` so a brand-new
  // buyer reads $0.00, never NaN.
  const lifetimeInvoiced = roundMoney(Number(lifetimeInvoicedAgg?._sum?.total ?? 0));
  const lifetimeReceived = roundMoney(Number(lifetimeReceivedAgg?._sum?.amount ?? 0));

  const transactions = [
    ...ledgerInvoicesWithPaid.map((i) => ({
      type: "INVOICE" as const,
      id: i.id,
      description: `Invoice #${i.invoiceNumber}`,
      date: i.createdAt.toISOString(),
      amount: roundMoney(Number(i.total)),
      runningBalance: -roundMoney(Number(i.total) - i.amountPaid),
      status: i.status,
    })),
    ...ledgerCreditNotes.map((c) => {
      const remaining = creditNoteRemaining(c, now);
      return {
        type: "CREDIT_NOTE" as const,
        id: c.id,
        description: `Credit Memo #${c.creditNoteNumber}`,
        date: c.createdAt.toISOString(),
        amount: -roundMoney(Number(c.amount)),
        runningBalance: remaining,
        status: c.status,
        expiresAt: c.expiresAt ? c.expiresAt.toISOString() : null,
      };
    }),
  ].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

  return {
    outstandingAmount: outstanding,
    overdueAmount: overdue,
    availableCredit,
    lifetimeInvoiced,
    lifetimeReceived,
    transactionsTruncated,
    transactions,
  };
}

/**
 * The operator statement body. `opts.includeExposure` (operator route only) adds
 * creditExposure/pendingExposure (D6 / B462); the keys are ABSENT otherwise.
 */
export async function buildOperatorStatement(
  prisma: PrismaService,
  customerId: string,
  opts?: { includeExposure?: boolean },
) {
  const INVOICE_SELECT = {
    id: true,
    invoiceNumber: true,
    total: true,
    status: true,
    dueDate: true,
    createdAt: true,
    expectedPaymentMethod: true, // SA-1026: feeds the staff-only toCollect tile; never returned per row
    payments: { select: { amount: true, status: true } },
  } as const;
  const CREDIT_NOTE_SELECT = {
    id: true,
    creditNoteNumber: true,
    amount: true,
    status: true,
    createdAt: true,
    amountUsed: true,
    expiresAt: true,
  } as const;
  const ADVANCE_PAYMENT_SELECT = {
    id: true,
    amount: true,
    balance: true,
    method: true,
    reference: true,
    receivedAt: true,
    sourcePaymentId: true,
  } as const;
  // REG-B110: the LEDGER caps below are for the transactions DISPLAY only —
  // the money figures (outstanding/overdue/availableCredit/advanceBalance)
  // are computed from the separate, uncapped OPEN-set reads further down,
  // never from a take-capped page (a customer with >100 open invoices was
  // silently under-reported).
  const LEDGER_INVOICE_CAP = 100;
  const LEDGER_CREDIT_NOTE_CAP = 50;
  const LEDGER_ADVANCE_CAP = 50;

  const now = new Date();
  const [
    openInvoices,
    ledgerInvoicesRaw,
    ledgerCreditNotesRaw,
    ledgerAdvancePaymentsRaw,
    pendingOrders,
    lifetimeInvoicedAgg,
    lifetimeReceivedAgg,
    exposure,
    sweepable,
    walletCredit,
  ] = await Promise.all([
    prisma.forTenant().invoice.findMany({
      // The ONE open-balance basis (SA-1164 22:05Z): settled/dead/forgiven out, an unsent DRAFT in only on a post-delivery order.
      where: { customerId, ...OPEN_BALANCE_INVOICE_WHERE },
      select: INVOICE_SELECT,
    }),
    prisma.forTenant().invoice.findMany({
      where: { customerId },
      orderBy: { createdAt: "desc" },
      take: LEDGER_INVOICE_CAP + 1,
      select: INVOICE_SELECT,
    }),
    prisma.forTenant().creditNote.findMany({
      where: { customerId },
      orderBy: { createdAt: "desc" },
      take: LEDGER_CREDIT_NOTE_CAP + 1,
      select: CREDIT_NOTE_SELECT,
    }),
    prisma.forTenant().advancePayment.findMany({
      where: { customerId },
      orderBy: { receivedAt: "desc" },
      take: LEDGER_ADVANCE_CAP + 1,
      select: ADVANCE_PAYMENT_SELECT,
    }),
    // Pending / confirmed / out-for-delivery orders not yet invoiced
    prisma.forTenant().order.findMany({
      where: {
        customerId,
        // The same open set `loadCreditExposure` uses (B584): a new open status can't reach the
        // block but miss this tile.
        status: { in: OPEN_ORDER_STATUSES },
      },
      select: { id: true, total: true, orderNumber: true, status: true, createdAt: true },
    }),
    // M1 — the statement header's "Invoiced Amount" / "Amount Received"
    // tiles are LIFETIME figures over the customer's WHOLE history, so the
    // DATABASE sums them: a reduce over the take-capped `transactions`
    // ledger below under-reports every customer with more history than one
    // capped page holds, right beside the uncapped Outstanding/Overdue.
    // Aggregates — no rows materialised, no cap to out-grow.
    prisma.forTenant().invoice.aggregate({
      _sum: { total: true },
      // DRAFT was never issued and VOID was cancelled — neither was billed.
      // PAID/OVERDUE/WRITTEN_OFF are real past billings and DO belong here.
      where: { customerId, status: { notIn: LIFETIME_INVOICED_EXCLUDED } },
    }),
    prisma.forTenant().invoicePayment.aggregate({
      _sum: { amount: true },
      // B421: feeds `lifetimeReceived` below — "money genuinely received",
      // so CREDIT_NOTE is excluded (never cash) but ADVANCE stays (an
      // advance application is the only place that already-real cash is
      // ever recorded — see RECEIVED_METHOD_FILTER's own doc). A DRAFT
      // (unconfirmed) or VOID (bounced check) payment is not money
      // received either way, via CONFIRMED_PAYMENT.
      where: { ...CONFIRMED_PAYMENT, method: RECEIVED_METHOD_FILTER, invoice: { customerId } },
    }),
    // D6 / B462: operator-only exposure (the credit block's own derivation); null = not asked.
    opts?.includeExposure
      ? loadCreditExposure(prisma.forTenant(), customerId)
      : Promise.resolve(null),
    // SA-998: operator-only, the credit the send-time sweep would apply (0 when the tenant's sweep is off); the
    // counter's check/card part-pay cap reads it. availableCredit above stays the display wallet.
    opts?.includeExposure
      ? sweepableCredits(prisma.forTenant(), {
          tenantId: prisma.getTenantId(),
          customerId,
          now: new Date(),
        })
      : Promise.resolve(null),
    // SA-1208 D7: the one available-credit read. The staff statement keeps its two tiles (notes, advances).
    loadAvailableCredit(prisma.forTenant(), customerId, now),
  ]);

  // Each ledger read asks for one row MORE than its cap; a read that comes
  // back over the cap is the proof that rows were left behind. The extra row
  // is sliced off before the ledger is built.
  const invoicesTruncated = ledgerInvoicesRaw.length > LEDGER_INVOICE_CAP;
  const creditNotesTruncated = ledgerCreditNotesRaw.length > LEDGER_CREDIT_NOTE_CAP;
  const advancesTruncated = ledgerAdvancePaymentsRaw.length > LEDGER_ADVANCE_CAP;
  const ledgerInvoices = ledgerInvoicesRaw.slice(0, LEDGER_INVOICE_CAP);
  const ledgerCreditNotes = ledgerCreditNotesRaw.slice(0, LEDGER_CREDIT_NOTE_CAP);
  const ledgerAdvancePayments = ledgerAdvancePaymentsRaw.slice(0, LEDGER_ADVANCE_CAP);
  // SA-1225 MED-1: the ledger row reads the same predicate as the tile, so an unconfirmed advance never shows AVAILABLE.
  const ledgerAdvanceSpend = await loadAdvanceSpendability(
    prisma.forTenant(),
    ledgerAdvancePayments,
  );

  // CONFIRMED (PAID) basis — a DRAFT (unconfirmed) payment must never count
  // as paid (F03/sumConfirmed); VOID (e.g. a bounced check, P5-12) already
  // doesn't. B421: `amountPaid` here is NEVER returned to the client — it
  // only feeds `total - amountPaid` (outstanding/runningBalance below), so
  // it deliberately stays the FULL confirmed total (sumConfirmed, not
  // splitConfirmed's cash-only figure): a credit note or advance genuinely
  // reduces what's outstanding on this invoice, same basis as
  // invoices.service.ts's own balanceDue.
  const withPaid = <T extends { payments: { amount: unknown; status: string }[] }>(rows: T[]) =>
    rows.map((i) => ({ ...i, amountPaid: sumConfirmed(i.payments) }));

  const openInvoicesWithPaid = withPaid(openInvoices);
  const ledgerInvoicesWithPaid = withPaid(ledgerInvoices);

  // H2: every money figure this statement returns is rounded to cents.
  // SA-1078 PR-1: the total is the sum of each invoice's CLAMPED balance (`statementOutstandingAmount`), never
  // `total - paid` summed raw, which netted an overpaid invoice against the others.
  const statementZone = await tenantTimeZone(prisma);
  const outstanding = statementOutstandingAmount(openInvoicesWithPaid, statementZone);

  const overdue = statementOverdueAmount(openInvoicesWithPaid, statementZone);

  // SA-1208 D7: notes and advances come from available-credit.ts, never recomputed. W-1473 C5 (R-948, supersedes
  // "the staff tiles stay two"): the staff tile also shows advances split by origin; staff-only, buyer view strips it.
  const availableCredit = walletCredit.notes;
  const advanceBalance = walletCredit.advances;
  const { advancesFromOverpayment, advancesPrepaid, frozenByBouncedCheck } = walletCredit;
  const { noteReturnCredit, noteOtherAdjustments } = walletCredit; // W-1473 PR-A: staff-only note split
  // SA-1214: the buyer route shows the TOTAL and a list that sums to it, both from this one read (buyer-statement-view.ts).
  const creditTotal = walletCredit.total;
  const creditItemsTruncated = walletCredit.items.length > BUYER_CREDIT_ITEMS_CAP;
  const creditItems = walletCredit.items.slice(0, BUYER_CREDIT_ITEMS_CAP).map((i) => ({
    kind: i.kind,
    id: i.id,
    date: i.date.toISOString(),
    remaining: i.remaining,
    // F8: a buyer never sees the staff-typed reference or method; an advance reads only as credit from a payment.
    description:
      i.kind === "NOTE"
        ? `Credit Memo #${i.number}`
        : `Credit from payment, ${tenantTodayDay(statementZone, i.date)}`,
  }));

  const pendingOrdersAmount = roundMoney(
    pendingOrders.reduce((sum, o) => sum + Number(o.total), 0),
  );

  // Aggregate over an empty set returns a NULL sum — `?? 0` so an untouched
  // customer reads $0.00, never NaN.
  const lifetimeInvoiced = roundMoney(Number(lifetimeInvoicedAgg?._sum?.total ?? 0));
  const lifetimeReceived = roundMoney(Number(lifetimeReceivedAgg?._sum?.amount ?? 0));

  // True whenever the transactions ledger below is a partial view of the
  // customer's full history (the ledger reads ALL statuses, capped) —
  // derived from the ledger read itself, never from the open-set size.
  // Read by the customer statement ledgers on web and mobile, which render a
  // partial-view line above the ledger when it is true and nothing when it is
  // false (LedgerTruncationNote on web, the mobile statement screen's line).
  const transactionsTruncated = invoicesTruncated || creditNotesTruncated || advancesTruncated;

  // W-2649 (staff only): which rows the Open balance counts, read from its own rows, so the screen never calls another "owed"
  const openIds = opts?.includeExposure ? new Set(openInvoices.map((i) => i.id)) : null;

  const transactions = [
    ...ledgerInvoicesWithPaid.map((i) => ({
      type: "INVOICE" as const,
      id: i.id,
      description: `Invoice #${i.invoiceNumber}`,
      date: i.createdAt.toISOString(),
      amount: roundMoney(Number(i.total)),
      runningBalance: -roundMoney(Number(i.total) - i.amountPaid),
      status: i.status,
      ...(openIds ? { inOpenBalance: openIds.has(i.id) } : {}),
    })),
    ...ledgerCreditNotes.map((c) => {
      const remaining = creditNoteRemaining(c, now);
      return {
        type: "CREDIT_NOTE" as const,
        id: c.id,
        description: `Credit Memo #${c.creditNoteNumber}`,
        date: c.createdAt.toISOString(),
        amount: -roundMoney(Number(c.amount)),
        runningBalance: remaining,
        status: c.status,
        expiresAt: c.expiresAt ? c.expiresAt.toISOString() : null,
      };
    }),
    ...ledgerAdvancePayments.map((a) => ({
      type: "ADVANCE_PAYMENT" as const,
      id: a.id,
      description: `Advance Payment${a.reference ? ` (${a.reference})` : ""}`,
      date: a.receivedAt.toISOString(),
      amount: roundMoney(Number(a.amount)),
      runningBalance: roundMoney(Number(a.balance)),
      status: !ledgerAdvanceSpend.spendable(a)
        ? "NOT_CONFIRMED"
        : Number(a.balance) > 0
          ? "AVAILABLE"
          : "USED",
    })),
  ].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

  return {
    outstandingAmount: outstanding,
    overdueAmount: overdue,
    availableCredit,
    advanceBalance,
    noteReturnCredit,
    noteOtherAdjustments,
    advancesFromOverpayment,
    advancesPrepaid,
    frozenByBouncedCheck,
    creditTotal,
    creditItems,
    creditItemsTruncated,
    pendingOrdersAmount,
    lifetimeInvoiced,
    lifetimeReceived,
    transactionsTruncated,
    transactions,
    ...(exposure
      ? {
          creditExposure: judgedExposure(exposure.counted, 0, exposure.openAdvances),
          pendingExposure: roundMoney(exposure.pendingExposure),
          autoApplyCredit: roundMoney(
            (sweepable ?? []).reduce(
              (sum: number, n: any) => sum + (Number(n.amount) - Number(n.amountUsed)),
              0,
            ),
          ),
        }
      : {}),
    // SA-1026 (staff only, same flag as the exposure): the buyer's read of this builder never gets the key
    ...(opts?.includeExposure ? { toCollect: toCollectSummary(openInvoicesWithPaid) } : {}),
    ...(opts?.includeExposure
      ? { dueSoon: statementDueSoon(openInvoicesWithPaid, statementZone, now) }
      : {}),
  };
}

/** The ACTIVITY ledger's source: the receivable basis (the reader's), issued on or before `toDay`, tenant-scoped. */
export async function loadActivityInvoices(
  prisma: Pick<PrismaService, "forTenant">,
  customerId: string,
  toDay: string,
  current = false,
): Promise<ActivityInvoiceInput[]> {
  const rows = await prisma.forTenant().invoice.findMany({
    where: {
      customerId,
      // A period that ends today has no issue cut: the reader's today body owes an invoice dated later, so the events must too.
      ...(current ? {} : { issueDate: { lt: new Date(`${nextDay(toDay)}T00:00:00.000Z`) } }),
      OR: [
        {
          status: {
            in: [...OPEN_INVOICE_STATUSES, InvoiceStatus.PAID, InvoiceStatus.WRITTEN_OFF],
          },
        },
        RECEIVABLE_DRAFT_WHERE,
      ],
    },
    orderBy: [{ issueDate: "asc" }, { invoiceNumber: "asc" }, { id: "asc" }],
    select: {
      id: true,
      invoiceNumber: true,
      status: true,
      total: true,
      issueDate: true,
      dueDate: true,
      writtenOffAt: true,
      paidAt: true,
      payments: {
        select: {
          amount: true,
          status: true,
          method: true,
          reference: true,
          paidAt: true,
          settledAt: true,
          voidedAt: true,
          bouncedAt: true,
        },
      },
    },
  });
  return rows.map((r) => ({
    ...r,
    total: Number(r.total),
    payments: r.payments.map((p) => ({ ...p, amount: Number(p.amount) })),
  }));
}
