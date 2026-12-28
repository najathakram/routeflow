import { randomUUID } from "crypto";
import { BadRequestException } from "@nestjs/common";
import { roundMoney } from "@routeflow/pricing";
import type { ReturnCashLeft } from "@routeflow/types";
import type { AfterCommit } from "../common/after-commit";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { startOfCalendarDay } from "../common/calendar-date";
import { stampDiscountMode } from "../common/discount-tax-mode"; // discount-source: exempt (builds a NEW document: no source to load, its own createdAt)
import { numberYear } from "../common/number-year";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { lockCreditNotes } from "../credit-notes/credit-note-locks";
import type { CreditNotesService } from "../credit-notes/credit-notes.service";
import { newInvoiceText, resolveDefaultTermsFor } from "../invoices/default-terms";
import { BILLABLE_CUSTOMER_SELECT, isBillableCustomer } from "../invoices/invoice-customer-move";
import { nsfFeeLineData, writeFeeInvoiceInTx } from "../invoices/nsf-fee-invoice";
import { orderInvoiceDue } from "../invoices/order-invoice-text";
import type { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { paidPayoutsOfNotes, payoutTotal } from "../refunds/refund-reader";
import { movePaidPayoutsInTx } from "../refunds/refund-writer";

/**
 * W-3361 PR 1a: the credit of a return was paid out in money and the return is then undone. The goods are the customer's
 * again, so the customer owes that money: it goes on an ordinary invoice in the undo's own transaction.
 */

type Cash = ReturnCashLeft & { customerId: string; paidOn: Date; payoutIds: string[] };
/** One return's cash, ready to bill. */
export type CashToBill = Cash & { returnNumber: string; tenantId: string };

/**
 * What was paid out of a return's memo, for the previews and the undo alike. Null when nothing was, or when the memo's use
 * is not exactly its pay-outs plus its live payments: then nobody knows where the rest went and the undo refuses as before.
 */
export async function readCashLeft(
  db: any,
  tenantId: string | null,
  creditNoteId: string,
): Promise<Cash | null> {
  if (!tenantId) return null;
  const outs = await paidPayoutsOfNotes(db, tenantId, [creditNoteId]);
  const amount = payoutTotal(outs);
  if (!(amount > 0)) return null;
  const memo = await db.creditNote.findFirst({
    where: { id: creditNoteId, status: { not: "VOID" } },
    select: { amountUsed: true, customerId: true, customer: { select: BILLABLE_CUSTOMER_SELECT } },
  });
  if (!memo) return null;
  const applied = await db.invoicePayment.aggregate({
    // scan-ok: draft-payment-not-void — CREDIT_NOTE payments are never DRAFT/PENDING (see cancelStandaloneInTx).
    where: { creditNoteId, method: "CREDIT_NOTE", status: { not: "VOID" } },
    _sum: { amount: true },
  });
  const known = roundMoney(amount + Number(applied._sum.amount ?? 0));
  if (roundMoney(Number(memo.amountUsed) - known) !== 0) return null;
  return {
    amount,
    inCash: outs.every((o) => o.tender === "CASH"),
    canBill: isBillableCustomer(memo.customer),
    customerId: memo.customerId,
    paidOn: new Date(Math.max(...outs.map((o) => o.refundedAt.getTime()))),
    payoutIds: outs.map((o) => o.id),
  };
}

/**
 * Right before the return's memo is taken back: the paid-out amount gets a memo of its own, fully used, and the pay-out rows
 * move there unchanged. Null, with nothing written, as `readCashLeft`; a customer nobody can bill is refused with the amount.
 */
export async function takeCashOffMemoInTx(
  creditNotes: CreditNotesService,
  tx: any,
  tenantId: string | null,
  ret: { id: string; returnNumber: string | null; creditNoteId: string },
): Promise<CashToBill | null> {
  await lockCreditNotes(tx, tenantId, [ret.creditNoteId]);
  const cash = await readCashLeft(tx, tenantId, ret.creditNoteId);
  if (!cash || !tenantId) return null;
  if (!cash.canBill)
    throw new BadRequestException({
      code: API_ERROR_CODES.RETURN_CREDIT_CONSUMED,
      message: `$${cash.amount.toFixed(2)} of this credit was paid out and this customer can't be billed, so the return can't be undone.`,
    });
  const returnNumber = ret.returnNumber ?? `RET-${ret.id.slice(0, 8)}`;
  const reason = `${cash.inCash ? "Cash" : "Credit"} paid out for ${returnNumber}`;
  const year = await numberYear(tx, tenantId);
  const own = await creditNotes.mintStandaloneInTx(
    tx,
    { customerId: cash.customerId, amount: cash.amount, reason },
    await creditNotes.numbering.reserveNext("CREDIT_NOTE", { year, tenantId, tx }),
    tenantId,
    [{ type: "Return", id: ret.id }],
  );
  await movePaidPayoutsInTx(tx, {
    tenantId,
    ids: cash.payoutIds,
    amount: cash.amount,
    from: ret.creditNoteId,
    to: own.id,
    returnId: ret.id,
    reason,
  });
  return { ...cash, returnNumber, tenantId };
}

/** One invoice for all the cash of one undo, a line per return, written as the returned-check fee's invoice is. */
export async function billCashLeftInTx(
  creditNotes: CreditNotesService,
  gateway: RouteFlowGateway,
  tx: any,
  after: AfterCommit,
  tenantId: string,
  left: CashToBill[],
): Promise<{ id: string; invoiceNumber: string; amount: number }> {
  const { numbering, commissionEngine } = creditNotes;
  const { customerId } = left[0];
  const zone = await tenantTimeZone(tx, { tenantId });
  const issueDate = startOfCalendarDay(new Date(), zone);
  // Every setting is read through this transaction, so it never waits for a second connection (B100).
  const terms = await resolveDefaultTermsFor(
    { forTenant: () => tx },
    { get: async (key) => (await tx.systemConfig.findFirst({ where: { key } }))?.value ?? null },
    customerId,
  );
  const config = await tx.tenantConfig.findUnique({
    where: { tenantId },
    select: { invoiceTerms: true },
  });
  const day = { timeZone: zone ?? "UTC", month: "short", day: "numeric" } as const;
  const invoice = await writeFeeInvoiceInTx(
    tx,
    after,
    { gateway, commissionEngine, tenantId },
    {
      feeInvoiceId: randomUUID(),
      invoiceNumber: await numbering.reserveNext("INVOICE", {
        year: await numberYear(tx, tenantId),
        tenantId,
        tx,
      }),
      customerId,
      issueDate,
      ...orderInvoiceDue(undefined, issueDate, terms.terms, terms.dueDays),
      terms: newInvoiceText(config?.invoiceTerms, null),
      stamp: stampDiscountMode(),
    },
    left.map((l) => ({
      ...nsfFeeLineData({}, l.amount),
      description: `${l.inCash ? "Cash" : "Credit"} paid out on ${l.paidOn.toLocaleDateString("en-US", day)} for ${l.returnNumber}. The goods are not back.`,
    })),
  );
  return { ...invoice, amount: roundMoney(left.reduce((sum, l) => sum + l.amount, 0)) };
}
