import { randomUUID } from "crypto";
import { ConflictException } from "@nestjs/common";
import { InvoiceStatus, type Invoice } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";
import type { AfterCommit } from "../common/after-commit";
import { startOfCalendarDay } from "../common/calendar-date";
import { isOpeningInvoice, isPaidBackCharge } from "../common/invoiced-sales";
import { stampDiscountMode } from "../common/discount-tax-mode"; // discount-source: exempt (builds a NEW document: no source to load, its own createdAt)
import { sumInvoiceTotalsStrict } from "../common/money-invariants.util";
import { CHECK_TRANSITIONS } from "../common/check-transitions";
import { NSF_FEE_VISIBLE_KEY } from "../common/staff-only-fields";
import { tenantTimeZone } from "../common/tenant-time-zone";
import type { RouteFlowGateway } from "../gateways/routeflow.gateway";
import type { PrismaService } from "../prisma/prisma.service";
import type { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { NSF_FEE_DESCRIPTION_PREFIX } from "../sales-agents/commission-math";
import { planCheckBounce } from "./check-bounce";
import { counterPay, type CounterPaymentScope, type TillUser } from "./counter-payment-guard";
import { newInvoiceText, resolveDefaultTermsFor } from "./default-terms";
import { BILLABLE_CUSTOMER_SELECT, isBillableCustomer } from "./invoice-customer-move";
import { stampInvoicePositions } from "./invoice-line-position";
import type { InvoicesService } from "./invoices.service";
import { InvoiceItemSystemKind } from "./nsf-line";
import { orderInvoiceDue } from "./order-invoice-text";
import { GROW_INVOICE_SELECT, writeOffLedgerSound } from "./written-off-grow";
import { writtenOffLocked } from "./written-off-rule";

/**
 * W-1903 (W-1893 PR-1): where a bounced-check bank fee is billed. The ONE module for the placement rule, the fee line, the
 * invoice writer, the delete guard and the buyer's fee note (panel decision 2026-12-10, option O2-amended).
 *
 * - On a WRITTEN_OFF invoice the fee is its own SENT, order-less invoice to the same customer, written in the bounce's
 *   transaction and linked both ways (`Invoice.feeForPaymentId`, `InvoicePayment.nsfFeeInvoiceId`). The written-off invoice
 *   (its total and its write-off events) never carries the fee.
 * - On every other status the fee stays a line on the bounced invoice, as before (`invoice-payments.ts`); both placements
 *   build the line through `nsfFeeLineData`.
 * - Deliberately NOT done: `send()`, the INVOICE_SENT notice, any email, the credit sweep and the credit-limit gate. The
 *   fee invoice is issued raw (precedent: the deposit-mirror issue in invoices.service.ts), like today's in-invoice fee,
 *   which raises an open total with no sweep either.
 */

/**
 * R1: the one placement predicate. A bank fee bills on its own invoice when the bounced invoice was written off, or is never
 * a sale (W-3415: the fee is one, and a line there would be left out of sales).
 */
export function feeBillsSeparately(
  inv: Pick<Invoice, "status" | "legacyDocumentId" | "feeForPaymentId">,
): boolean {
  return inv.status === "WRITTEN_OFF" || isOpeningInvoice(inv) || isPaidBackCharge(inv);
}

/**
 * R2: the one builder of the fee line, for both placements (the in-invoice writer in `invoice-payments.ts` adds the invoice
 * id and the position; the fee invoice takes it as its only line). Untaxed, quantity 1, the rounded fee as price and subtotal.
 */
export function nsfFeeLineData(
  payment: { paymentNumber?: string | null; reference?: string | null },
  fee: number,
) {
  const amount = roundMoney(fee);
  const tail = payment.paymentNumber
    ? ` ${payment.paymentNumber}`
    : payment.reference
      ? ` ${payment.reference}`
      : "";
  return {
    description: `${NSF_FEE_DESCRIPTION_PREFIX}${tail}`,
    qty: 1,
    unitPrice: amount,
    discount: 0,
    taxRate: 0,
    subtotal: amount,
    // #2169 (SA-395): the ONE writer of systemKind. Every consumer that needs to know "is this the NSF fee line" reads it
    // through the shared predicate (invoices/nsf-line.ts), never by re-matching the description prefix above.
    systemKind: InvoiceItemSystemKind.NSF_FEE,
  };
}

/** The payment facts the plan judges: the check's own state, and the tender shape `counterPay.assertOpen` reads. */
const PLAN_PAYMENT_SELECT = {
  method: true,
  status: true,
  checkStatus: true,
  paymentGroupId: true,
  paidAt: true,
} as const;

/** What the unlocked plan reserved and read before the bounce's transaction opens (R3). A retry reuses it. */
export interface NsfFeeInvoicePlan {
  /** The fee invoice's id, minted here so the bounce's compare-and-swap writes the payment's link in its own data (no second update). */
  feeInvoiceId: string;
  invoiceNumber: string;
  customerId: string;
  issueDate: Date;
  dueDate: Date;
  paymentTermsLabel: string | null;
  /** The tenant's default invoice terms text, as a staff-created invoice takes it (notes stay empty). */
  terms: string | null;
  stamp: ReturnType<typeof stampDiscountMode>;
}

export interface NsfFeePlanDeps {
  prisma: PrismaService;
  svc: Pick<
    InvoicesService,
    "nextInvoiceNumber" | "resolveDefaultTerms" | "resolveTenantInvoiceDefaults"
  >;
}

/**
 * R3: plan a fee invoice off the transaction (it runs before `runCheckStatusTx`, outside `retryOnTxConflict`). Null unless
 * EVERY condition holds on an unlocked read: a BOUNCED request with a fee above 0, an invoice whose fee bills separately, a live
 * CHECK payment and, for a WRITTEN_OFF one, the acknowledgement, a billable customer and a sound ledger. Only then does it run the refusals the
 * transaction could still raise on a click staff would simply retry (the check's transition, the till's closed window, the
 * kept credit's plan: the same functions, so no copy), read the header defaults and, LAST, reserve the number. So a refusal
 * burns none; only a true race after this point does. A null plan decides nothing: the transaction decides, under the lock.
 */
export async function planNsfFeeInvoice(
  deps: NsfFeePlanDeps,
  args: {
    invoiceId: string;
    paymentId: string;
    dto: {
      status: string;
      nsfFeeAmount?: number | null;
      ackWriteOffGrow?: boolean;
    };
    tz: string | null;
    /** The till scope and the signed-in user `setCheckStatus` already holds: the pre-checks judge them as the transaction does. */
    till: CounterPaymentScope | null;
    by: TillUser;
  },
): Promise<NsfFeeInvoicePlan | null> {
  const { dto } = args;
  if (dto.status !== "BOUNCED") return null;
  if (!(roundMoney(dto.nsfFeeAmount ?? 0) > 0)) return null;
  const db = deps.prisma.forTenant();
  const inv = await db.invoice.findUnique({
    where: { id: args.invoiceId },
    select: { ...GROW_INVOICE_SELECT, customerId: true },
  });
  if (!inv || !feeBillsSeparately(inv)) return null;
  const writtenOff = inv.status === InvoiceStatus.WRITTEN_OFF;
  if (writtenOff && dto.ackWriteOffGrow !== true) return null;
  const pay = await db.invoicePayment.findFirst({
    where: { id: args.paymentId, invoiceId: args.invoiceId },
    select: PLAN_PAYMENT_SELECT,
  });
  if (!pay || pay.method !== "CHECK" || pay.status === "VOID") return null;
  if (writtenOff) {
    const customer = await db.customer.findFirst({
      where: { id: inv.customerId },
      select: BILLABLE_CUSTOMER_SELECT,
    });
    if (!isBillableCustomer(customer) || !(await writeOffLedgerSound(db, inv))) return null;
  }
  // The refusals below would be raised by the transaction too (it stays the authority); asking first means the staff's retry
  // finds no number burnt. The transition: null here, the transaction names it (400).
  if (!CHECK_TRANSITIONS[pay.checkStatus ?? "RECORDED"].includes("BOUNCED")) return null;
  await counterPay.assertOpen(db as never, args.till, pay); // the closed till window: 409 COUNTER_SALE_DAY_CLOSED
  await planCheckBounce(deps.prisma, args.paymentId, args.by, dto.status); // the kept credit: VOID_SALE on each till invoice, one customer
  const terms = await deps.svc.resolveDefaultTerms(inv.customerId);
  // the long-form terms text a staff-created invoice takes from the tenant settings: the helper create() reads, and its
  // blank rule (newInvoiceText: a blank is no terms, never "" or whitespace)
  const tenantDefaults = await deps.svc.resolveTenantInvoiceDefaults();
  const issueDate = startOfCalendarDay(new Date(), args.tz);
  const { dueDate, paymentTermsLabel } = orderInvoiceDue(
    undefined,
    issueDate,
    terms.terms,
    terms.dueDays,
  );
  // B100: reserved last, off the transaction, so a refusal above never leaves a gap and the bounce never opens a second connection
  const invoiceNumber = await deps.svc.nextInvoiceNumber();
  return {
    feeInvoiceId: randomUUID(),
    invoiceNumber,
    customerId: inv.customerId,
    issueDate,
    dueDate,
    paymentTermsLabel,
    terms: newInvoiceText(tenantDefaults.terms, null),
    stamp: stampDiscountMode(),
  };
}

/** R4 (b), under the lock: a written-off invoice's fee needs a billable customer, else the coded 409 (door bounce-fee). */
export async function assertFeeCustomerBillable(
  tx: any,
  inv: { customerId: string; invoiceNumber: string | null; status: string },
): Promise<void> {
  if (inv.status !== InvoiceStatus.WRITTEN_OFF) return; // before W-3415 this fee went through for anyone
  const customer = await tx.customer.findFirst({
    where: { id: inv.customerId },
    select: BILLABLE_CUSTOMER_SELECT,
  });
  if (!isBillableCustomer(customer)) throw writtenOffLocked("bounce-fee", inv.invoiceNumber);
}

/** R4 (d): the invoice moved to WRITTEN_OFF between the plan and the lock. Never mint inside the transaction (B100): retry the click. */
export function feePlanMissing(): ConflictException {
  return new ConflictException({
    code: API_ERROR_CODES.INVOICE_CHANGED_CONCURRENTLY,
    message: "The invoice changed while the check was being marked bounced. Try again.",
  });
}

export interface NsfFeeWriterDeps {
  gateway: RouteFlowGateway;
  commissionEngine: Pick<CommissionEngineService, "syncInvoiceCommissionSafe">;
  tenantId: string | null;
}

/**
 * R5: write the fee invoice inside the bounce's transaction, under the written-off invoice's lock, after the compare-and-swap:
 * the plan's number, the written-off invoice's customer, no order, SENT, the one line from `nsfFeeLineData`, the totals
 * from the pricing helper, the link to the payment; the payment's link back rides the bounce's own compare-and-swap write in this same
 * transaction (L-301), so a lost race links nothing and writes no invoice. Status
 * and `sentAt` are written directly: no `send()`, so no notice, no email and no credit sweep.
 */
export async function billNsfFeeInvoiceInTx(
  tx: any,
  after: AfterCommit,
  deps: NsfFeeWriterDeps,
  plan: NsfFeeInvoicePlan,
  ctx: {
    payment: {
      id: string;
      paymentNumber?: string | null;
      reference?: string | null;
    };
    fee: number;
    /** The written-off invoice's customer as read under its lock (never the plan's earlier read). */
    customerId: string;
  },
): Promise<{ id: string; invoiceNumber: string }> {
  return writeFeeInvoiceInTx(
    tx,
    after,
    deps,
    { ...plan, customerId: ctx.customerId },
    [nsfFeeLineData(ctx.payment, ctx.fee)],
    ctx.payment.id,
  );
}

/**
 * The writer itself: an order-less SENT invoice of stamped fee lines. Shared by the returned-check fee and by a return's cash
 * that was paid out before the return was undone (returns/cash-left.ts, W-3361), which has no payment to link.
 */
export async function writeFeeInvoiceInTx(
  tx: any,
  after: AfterCommit,
  deps: NsfFeeWriterDeps,
  plan: NsfFeeInvoicePlan,
  feeLines: Array<ReturnType<typeof nsfFeeLineData>>,
  feeForPaymentId?: string,
): Promise<{ id: string; invoiceNumber: string }> {
  const lines = stampInvoicePositions(feeLines);
  const totals = sumInvoiceTotalsStrict(lines, {
    discountBase: plan.stamp.discountMode,
  });
  const created = await tx.invoice.create({
    data: {
      id: plan.feeInvoiceId, // minted in the plan: the bounce compare-and-swap already linked the payment to it
      invoiceNumber: plan.invoiceNumber,
      createdAt: plan.stamp.createdAt,
      customerId: plan.customerId,
      status: InvoiceStatus.SENT,
      sentAt: new Date(),
      issueDate: plan.issueDate,
      dueDate: plan.dueDate,
      paymentTermsLabel: plan.paymentTermsLabel,
      terms: plan.terms,
      subtotal: roundMoney(totals.subtotal),
      taxAmount: roundMoney(totals.tax),
      total: roundMoney(totals.total),
      feeForPaymentId: feeForPaymentId ?? null,
      lineGrouping: null, // fee lines only: never grouped (as the historical import, where a mode never applies)
      items: { create: lines },
    },
    select: {
      id: true,
      invoiceNumber: true,
      customerId: true,
      status: true,
      total: true,
    },
  });
  await deps.commissionEngine.syncInvoiceCommissionSafe(created.id, tx);
  after.defer(deps.gateway).emitInvoiceUpdated(deps.tenantId, {
    invoiceId: created.id,
    invoiceNumber: created.invoiceNumber,
    customerId: created.customerId,
    status: created.status,
    total: Number(created.total),
  });
  return { id: created.id, invoiceNumber: created.invoiceNumber };
}

/**
 * The header of an invoice that bills money already paid out, made inside the caller's transaction. Every setting is read
 * through that transaction, so it never waits for a second connection (B100). Shared by an undone return (W-3361) and by
 * kept credit whose payment failed (W-3415).
 */
export async function planPaidOutInvoiceInTx(
  tx: any,
  of: { tenantId: string; customerId: string; invoiceNumber: string },
): Promise<NsfFeeInvoicePlan & { zone: string | null }> {
  const { tenantId, customerId, invoiceNumber } = of;
  const zone = await tenantTimeZone(tx, { tenantId });
  const issueDate = startOfCalendarDay(new Date(), zone);
  const terms = await resolveDefaultTermsFor(
    { forTenant: () => tx },
    { get: async (key) => (await tx.systemConfig.findFirst({ where: { key } }))?.value ?? null },
    customerId,
  );
  const config = await tx.tenantConfig.findUnique({
    where: { tenantId },
    select: { invoiceTerms: true },
  });
  return {
    feeInvoiceId: randomUUID(),
    invoiceNumber,
    customerId,
    issueDate,
    ...orderInvoiceDue(undefined, issueDate, terms.terms, terms.dueDays),
    terms: newInvoiceText(config?.invoiceTerms, null),
    stamp: stampDiscountMode(),
    zone,
  };
}

/** One line per pay-out: "Cash paid out on Dec 22", then `tail`. */
export function paidOutLineData(
  out: { amount: number; refundedAt: Date },
  what: "Cash" | "Credit",
  zone: string | null,
  tail: string,
) {
  const day = { timeZone: zone ?? "UTC", month: "short", day: "numeric" } as const;
  return {
    ...nsfFeeLineData({}, out.amount),
    description: `${what} paid out on ${out.refundedAt.toLocaleDateString("en-US", day)}${tail}`,
  };
}

/** How the line ends that bills credit paid out of an undone return (W-3361, `returns/cash-left.ts`). */
export const PAID_OUT_LINE_END = "The goods are not back.";

/** How the line ends that bills kept credit paid out before its payment failed (W-3415, `kept-credit-paid-out.ts`). */
export const PAYMENT_FAILED_LINE_END = "The payment it came from never arrived.";

/** Why such a line can't be re-priced: a returned-check fee unless it is one of the paid-out lines. */
export const feeLinePriceLocked = (line: { description: string }): string => {
  if (line.description.endsWith(PAID_OUT_LINE_END))
    return "This line bills credit that was already paid out, so its price can't change. To waive the amount, void this invoice.";
  if (line.description.endsWith(PAYMENT_FAILED_LINE_END))
    return "This line bills credit that was paid out before its payment failed, so its price can't change. To waive the amount, void this invoice.";
  return "The NSF fee line can't be re-priced. Void the bounce or issue a credit memo instead.";
};

/** R7: an invoice that bills a returned-check fee is voided, never deleted (its payment's link would dangle). */
export function assertNotFeeInvoice(inv: { feeForPaymentId?: string | null }): void {
  if (inv.feeForPaymentId && !isPaidBackCharge(inv))
    throw new ConflictException({
      code: API_ERROR_CODES.NSF_FEE_INVOICE_LINKED,
      message: "This invoice bills a returned-check fee, so it can't be deleted. Void it instead.",
    });
}

/**
 * R7: the fee note a buyer reads on a bounced payment. A payment whose fee went to its own invoice shows the fee only while
 * that invoice is billed: missing, VOID or DRAFT shows nothing (a waived fee is never shown as owed). An unlinked
 * (in-invoice) fee reads as it always did.
 */
export function shownNsfFee(
  payment: { nsfFeeAmount?: unknown; nsfFeeInvoiceId?: string | null },
  feeInvoiceStatus: string | null | undefined,
): number | null {
  if (payment.nsfFeeAmount == null) return null;
  const waived =
    !feeInvoiceStatus ||
    feeInvoiceStatus === InvoiceStatus.VOID ||
    feeInvoiceStatus === InvoiceStatus.DRAFT;
  if (payment.nsfFeeInvoiceId && waived) return null;
  return Number(payment.nsfFeeAmount);
}

/** One read by ids for a page of payments (none when no row is linked): fee invoice id to its status. */
export async function feeInvoiceStatuses(
  db: {
    invoice: {
      findMany(args: any): Promise<Array<{ id: string; status: string }>>;
    };
  },
  payments: ReadonlyArray<{ nsfFeeInvoiceId?: string | null }>,
): Promise<Map<string, string>> {
  const statusOf = new Map<string, string>();
  const wanted = new Set<string>();
  for (const p of payments) if (p.nsfFeeInvoiceId) wanted.add(p.nsfFeeInvoiceId);
  if (wanted.size === 0) return statusOf;
  const found = await db.invoice.findMany({
    where: { id: { in: [...wanted] } },
    select: { id: true, status: true },
  });
  for (const row of found) statusOf.set(row.id, row.status);
  return statusOf;
}

/**
 * The payment rows of an invoice read, each one linked to a fee invoice carrying `NSF_FEE_VISIBLE_KEY` (a derived flag, never
 * stored): whether `shownNsfFee` shows its fee. The buyer projection (`common/staff-only-fields.ts`) reads the flag, so it
 * never needs this module (which pulls the services in); a linked row with no flag reads as hidden.
 */
export async function withNsfFeeVisible<
  P extends { nsfFeeAmount?: unknown; nsfFeeInvoiceId?: string | null },
>(db: Parameters<typeof feeInvoiceStatuses>[0], payments: readonly P[]): Promise<P[]> {
  const status = await feeInvoiceStatuses(db, payments);
  return payments.map((p) =>
    p.nsfFeeInvoiceId
      ? {
          ...p,
          [NSF_FEE_VISIBLE_KEY]: shownNsfFee(p, status.get(p.nsfFeeInvoiceId)) !== null,
        }
      : p,
  );
}
