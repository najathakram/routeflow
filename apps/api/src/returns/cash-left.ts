import { randomUUID } from "crypto";
import { BadRequestException, ConflictException } from "@nestjs/common";
import { roundMoney } from "@routeflow/pricing";
import type { OlderInvoiceNow, ReturnCashLeft } from "@routeflow/types";
import { operatorDeniedGroups } from "../auth/permissions/operator-denied-groups";
import type { PermissionPrincipal } from "../auth/permissions/operator-permissions.service";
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
import {
  PAID_OUT_LINE_END,
  nsfFeeLineData,
  writeFeeInvoiceInTx,
} from "../invoices/nsf-fee-invoice";
import { orderInvoiceDue } from "../invoices/order-invoice-text";
import type { RecorderUser } from "../invoices/payment-row-writer";
import type { RouteFlowGateway } from "../gateways/routeflow.gateway";
import type { PrismaService } from "../prisma/prisma.service";
import { paidPayoutsOfNotes, payoutTotal } from "../refunds/refund-reader";
import { movePaidPayoutsInTx } from "../refunds/refund-writer";
import * as olderInvoice from "./cash-on-older-invoice";
import type { UndoReturnDto } from "./dto/undo-return.dto";
import {
  gapFactorOf,
  readNeverBilledGap,
  takeNeverBilledPieces,
  MAX_PIECE_PACK,
} from "./never-billed-gap";

/**
 * W-3361 PR 1a: the credit of a return was paid out in money and the return is then undone. The goods are the customer's
 * again, so the customer owes that money: it goes on an ordinary invoice in the undo's own transaction.
 */

type Cash = ReturnCashLeft & {
  customerId: string;
  outs: Array<{ id: string; amount: number; refundedAt: Date }>;
};
/** `paidFrom`: the older invoice, when the person put the balance there. */
export type CashInvoice = {
  id: string;
  invoiceNumber: string;
  amount: number;
  paidFrom?: OlderInvoiceNow;
};
/** What the page showed, as sent with the undo. */
type Shown = { cash: number; older?: { id: string; owes?: number } };

type Undone = { id: string; returnNumber: string | null };
const numberOf = (ret: Undone) => ret.returnNumber ?? `RET-${ret.id.slice(0, 8)}`;
const lineEnd = (returnNumber: string) => ` for ${returnNumber}. ${PAID_OUT_LINE_END}`;

/**
 * True when another live return of the same sale keeps credit for pieces nobody was billed for: its credited pieces would still
 * fit the sale's never-billed count. The undo would then save with too little owed, so it is refused as before. The next pull
 * requests of W-3361 correct that credit and take this stop out.
 */
async function othersOverCredited(db: any, creditNoteId: string): Promise<boolean> {
  const ret = await db.return.findFirst({
    where: { creditNoteId },
    select: { id: true, orderId: true, items: { select: { sourceOrderId: true } } },
  });
  const sales = new Set<string>((ret?.items ?? []).map((i: any) => i.sourceOrderId ?? ret.orderId));
  for (const orderId of sales) {
    const live = { status: "REFUNDED", id: { not: ret.id } };
    const items = await db.returnItem.findMany({
      where: {
        OR: [
          { return: { ...live, orderId, kind: "STANDARD" } },
          { sourceOrderId: orderId, return: { ...live, kind: "INLINE" } },
        ],
      },
      include: { return: { select: { kind: true } } },
    });
    const gap = await readNeverBilledGap(db, orderId, { excludeReturnId: ret.id });
    for (const i of items) {
      const pack = gapFactorOf(gap, i.productId);
      const units = Number(i.qty) - Number(i.neverBilledQty ?? 0);
      const credited = units * (i.return.kind === "INLINE" ? 1 : (pack ?? 1));
      // Pieces that can't be counted are not "none": refused as before.
      if (credited > 0 && (pack == null || pack > MAX_PIECE_PACK)) return true;
      if (takeNeverBilledPieces(gap, i.productId, credited) > 0) return true;
    }
  }
  return false;
}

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
  // scan-ok: draft-payment-not-void — CREDIT_NOTE payments are never DRAFT/PENDING (see cancelStandaloneInTx).
  const applied = await db.invoicePayment.aggregate({
    where: { creditNoteId, method: "CREDIT_NOTE", status: { not: "VOID" } },
    _sum: { amount: true },
  });
  const known = roundMoney(amount + Number(applied._sum.amount ?? 0));
  if (roundMoney(Number(memo.amountUsed) - known) !== 0) return null;
  return {
    amount,
    inCash: outs.every((o) => o.tender === "CASH"),
    canBill: isBillableCustomer(memo.customer),
    overCredited: await othersOverCredited(db, creditNoteId),
    customerId: memo.customerId,
    outs: outs
      .map((o) => ({ id: o.id, amount: roundMoney(Number(o.amount)), refundedAt: o.refundedAt }))
      .sort((a, b) => a.refundedAt.getTime() - b.refundedAt.getTime()),
  };
}

/** For the previews: what was paid out, and the older invoice as the other place for it. */
export async function previewCashLeft(
  db: any,
  tenantId: string | null,
  creditNoteId: string,
): Promise<ReturnCashLeft | null> {
  const cash = await readCashLeft(db, tenantId, creditNoteId);
  if (!cash?.canBill || cash.overCredited) return cash;
  return { ...cash, older: await olderInvoice.readOlderInvoice(db, creditNoteId, cash.amount) };
}

/** What the page showed, as sent with the undo. Somebody without FINANCE never agrees to a bill: as not sent. */
export async function shownCash(
  prisma: PrismaService,
  user: PermissionPrincipal,
  dto?: UndoReturnDto,
): Promise<Shown | undefined> {
  if (dto?.expectedCash === undefined) return undefined;
  if ((await operatorDeniedGroups(prisma, user)).includes("FINANCE")) return undefined;
  const { expectedCash: cash, olderInvoiceId: id, olderOwes: owes } = dto;
  return { cash, ...(id && { older: { id, owes } }) };
}

const consumed = (message: string = API_ERROR_CODES.RETURN_CREDIT_CONSUMED) =>
  new BadRequestException({ code: API_ERROR_CODES.RETURN_CREDIT_CONSUMED, message });

/**
 * Right before the return's memo is taken back: the paid-out amount gets a memo of its own, fully used, the pay-out rows move
 * there unchanged, and one ordinary invoice bills them, a line per pay-out. Null, with nothing written, as `readCashLeft`.
 * Refused with nothing written: an amount the page never showed (`shown`), or a customer nobody can bill.
 */
export async function billCashLeftInTx(
  creditNotes: CreditNotesService,
  gateway: RouteFlowGateway,
  tx: any,
  after: AfterCommit,
  ret: Undone & {
    creditNoteId: string;
    tenantId: string | null;
    shown?: Shown;
    user: RecorderUser;
  },
): Promise<CashInvoice | null> {
  const { tenantId, shown } = ret;
  await lockCreditNotes(tx, tenantId, [ret.creditNoteId]);
  const cash = await readCashLeft(tx, tenantId, ret.creditNoteId);
  if (cash && (cash.overCredited || shown === undefined)) throw consumed();
  if (shown !== undefined && shown.cash !== (cash?.amount ?? 0))
    throw new ConflictException({
      code: API_ERROR_CODES.RETURN_CANCEL_RETRY,
      message: "What was paid out of this credit changed. Check it and try again.",
    });
  if (!cash || !tenantId) return null;
  const { amount, customerId, outs } = cash;
  if (!cash.canBill)
    throw consumed(
      `$${roundMoney(amount).toFixed(2)} of this credit was paid out and this customer can't be billed, so the return can't be undone.`,
    );
  const { numbering, commissionEngine } = creditNotes;
  const what = cash.inCash ? "Cash" : "Credit";
  const returnNumber = numberOf(ret);
  const year = await numberYear(tx, tenantId);
  const invoiceNumber = await numbering.reserveNext("INVOICE", { year, tenantId, tx });
  const reason = `${what} paid out for ${returnNumber}, billed on ${invoiceNumber}`;
  const own = await creditNotes.mintStandaloneInTx(
    tx,
    { customerId, amount, reason },
    await numbering.reserveNext("CREDIT_NOTE", { year, tenantId, tx }),
    tenantId,
    [{ type: "Return", id: ret.id }],
  );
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
  // Written as the returned-check fee's invoice is.
  const invoice = await writeFeeInvoiceInTx(
    tx,
    after,
    { gateway, commissionEngine, tenantId },
    {
      feeInvoiceId: randomUUID(),
      invoiceNumber,
      customerId,
      issueDate,
      ...orderInvoiceDue(undefined, issueDate, terms.terms, terms.dueDays),
      terms: newInvoiceText(config?.invoiceTerms, null),
      stamp: stampDiscountMode(),
    },
    outs.map((o) => ({
      ...nsfFeeLineData({}, o.amount),
      description: `${what} paid out on ${o.refundedAt.toLocaleDateString("en-US", day)}${lineEnd(returnNumber)}`,
    })),
  );
  await movePaidPayoutsInTx(tx, {
    tenantId,
    ids: outs.map((o) => o.id),
    amount,
    from: ret.creditNoteId,
    to: own.id,
    refs: [
      { type: "Return", id: ret.id },
      { type: "Invoice", id: invoice.id },
    ],
    reason,
  });
  if (!shown?.older) return { ...invoice, amount };
  const paidFrom = await olderInvoice.payFromOlderInvoiceInTx(
    creditNotes,
    gateway,
    tx,
    after,
    { ...ret, tenantId },
    shown.older,
    { invoiceId: invoice.id, invoiceNumber, returnNumber, amount, timeZone: zone },
  );
  return { ...invoice, amount, paidFrom };
}

/** The refusal of a second undo: when the first one billed a pay-out, it names that invoice (the first answer may be lost). */
export async function alreadyUndone(
  tx: any,
  ret: Undone,
  message: string,
): Promise<string | { message: string; cashInvoice: CashInvoice }> {
  const line = await tx.invoiceItem.findFirst({
    where: { systemKind: "NSF_FEE", description: { endsWith: lineEnd(numberOf(ret)) } },
    select: { invoice: { select: { id: true, invoiceNumber: true, total: true } } },
  });
  if (!line) return message;
  const { id, invoiceNumber, total } = line.invoice;
  const paidFrom = await olderInvoice.olderInvoiceBehind(tx, id);
  const cashInvoice = { id, invoiceNumber, amount: Number(total), ...(paidFrom && { paidFrom }) };
  return { message, cashInvoice };
}
