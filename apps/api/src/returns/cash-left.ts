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
 * W-3361: the credit of a return was paid out in money, and an undo leaves less to credit than that. The customer has the goods
 * and the money, so the money is owed: one ordinary invoice bills it in the undo's own transaction.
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

/** What one undo bills: each memo gives up its paid-out part (`takeCashOffInTx`), then one invoice bills them all. */
export interface CashBill {
  door: { creditNotes: CreditNotesService; gateway: RouteFlowGateway };
  tx: any;
  after: AfterCommit;
  tenantId: string | null;
  user: RecorderUser;
  /** Undefined: the page showed nothing, so nothing is billed. */
  shown?: Shown;
  id: string;
  invoiceNumber: string;
  taken: Array<Cash & { ret: Undone & olderInvoice.CashReturn }>;
}

type Undone = { id: string; returnNumber: string | null };
const numberOf = (ret: Undone) => ret.returnNumber ?? `RET-${ret.id.slice(0, 8)}`;
const lineEnd = (returnNumber: string) => ` for ${returnNumber}. ${PAID_OUT_LINE_END}`;

/**
 * True when another live return of the same sale keeps credit for pieces nobody was billed for: its credited pieces would still
 * fit the sale's never-billed count. The undo would then save with too little owed, so it is refused as before. "Record return"
 * asks after `settleSaleCreditInTx`: only what that couldn't correct is left.
 */
export async function othersOverCredited(db: any, creditNoteId: string): Promise<boolean> {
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
    customerId: memo.customerId,
    outs: outs
      .map((o) => ({ id: o.id, amount: roundMoney(Number(o.amount)), refundedAt: o.refundedAt }))
      .sort((a, b) => a.refundedAt.getTime() - b.refundedAt.getTime()),
  };
}

/** For the preview of a "Create Return": what was paid out, and the older invoice as the other place for it. */
export async function previewCashLeft(
  db: any,
  tenantId: string | null,
  creditNoteId: string,
): Promise<ReturnCashLeft | null> {
  const cash = await readCashLeft(db, tenantId, creditNoteId);
  if (!cash) return null;
  const overCredited = await othersOverCredited(db, creditNoteId);
  if (!cash.canBill || overCredited) return { ...cash, overCredited };
  return {
    ...cash,
    overCredited,
    older: await olderInvoice.readOlderInvoice(db, [{ creditNoteId }], cash.amount),
  };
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

export const consumed = (message: string = API_ERROR_CODES.RETURN_CREDIT_CONSUMED) =>
  new BadRequestException({ code: API_ERROR_CODES.RETURN_CREDIT_CONSUMED, message });

/** Opens the undo's bill. Its number comes before any credit memo's, as everywhere both are taken; none for a page that showed 0. */
export async function openCashBillInTx(
  by: Omit<CashBill, "id" | "invoiceNumber" | "taken">,
): Promise<CashBill> {
  const { tx, tenantId, shown } = by;
  const invoiceNumber =
    tenantId && shown?.cash
      ? await by.door.creditNotes.numbering.reserveNext("INVOICE", {
          year: await numberYear(tx, tenantId),
          tenantId,
          tx,
        })
      : "";
  return { ...by, id: randomUUID(), invoiceNumber, taken: [] };
}

/**
 * Right before a return's memo is taken back: the paid-out amount gets a memo of its own, fully used, and the pay-out rows move
 * there unchanged. The caller holds the memo. False, with nothing written, where `readCashLeft` is null; refused when the page
 * showed nothing or nobody can be billed.
 */
export async function takeCashOffInTx(
  bill: CashBill,
  ret: Undone & olderInvoice.CashReturn,
): Promise<boolean> {
  const { tx, tenantId } = bill;
  const { creditNotes } = bill.door;
  const cash = await readCashLeft(tx, tenantId, ret.creditNoteId);
  if (!cash || !tenantId) return false;
  if (!bill.shown) throw consumed();
  const { amount, customerId, outs } = cash;
  if (!cash.canBill)
    throw consumed(
      `$${roundMoney(amount).toFixed(2)} of this credit was paid out and this customer can't be billed, so the return can't be undone.`,
    );
  const reason = `${cash.inCash ? "Cash" : "Credit"} paid out for ${numberOf(ret)}, billed on ${bill.invoiceNumber}`;
  const refs = [{ type: "Return", id: ret.id }];
  const year = await numberYear(tx, tenantId);
  const own = await creditNotes.mintStandaloneInTx(
    tx,
    { customerId, amount, reason },
    await creditNotes.numbering.reserveNext("CREDIT_NOTE", { year, tenantId, tx }),
    tenantId,
    refs,
  );
  await movePaidPayoutsInTx(tx, {
    tenantId,
    ids: outs.map((o) => o.id),
    amount,
    from: ret.creditNoteId,
    to: own.id,
    billed: true,
    refs: [...refs, { type: "Invoice", id: bill.id }],
    reason,
  });
  bill.taken.push({ ...cash, ret });
  return true;
}

/** A return's memo is replaced and what was paid out of it is still due: the pay-out rows move to the new memo. False as above. */
export async function movePaidOutInTx(
  tx: any,
  ret: { id: string; tenantId: string | null },
  from: string,
  to: string,
): Promise<boolean> {
  const { id, tenantId } = ret;
  const cash = await readCashLeft(tx, tenantId, from);
  if (!cash || !tenantId) return false;
  await movePaidPayoutsInTx(tx, {
    tenantId,
    ids: cash.outs.map((o) => o.id),
    amount: cash.amount,
    from,
    to,
    billed: false,
    refs: [{ type: "Return", id }],
    reason: "Its credit memo was replaced",
  });
  return true;
}

const sumOf = (taken: Cash[]) => roundMoney(taken.reduce((n, t) => n + t.amount, 0));

/** For the preview of a "Record return", read inside the undo it rolls back: what the bill would be. */
export async function readCashBill(
  { tx, taken }: CashBill,
  ownNoteId: string | null,
): Promise<ReturnCashLeft | null> {
  if (taken.length === 0) return null;
  const amount = sumOf(taken);
  const rets = taken.map((t) => t.ret);
  return {
    amount,
    inCash: taken.every((t) => t.inCash),
    canBill: true,
    ofOthers: sumOf(taken.filter((t) => t.ret.creditNoteId !== ownNoteId)),
    older: await olderInvoice.readOlderInvoice(tx, rets, amount),
  };
}

/** The live credit payments on each invoice. Read before and after an undo, the difference is what the invoice owes again. */
export const creditOnInvoices = (tx: any, ids: string[]): Promise<any[]> =>
  tx.invoice.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      invoiceNumber: true,
      // scan-ok: draft-payment-not-void — CREDIT_NOTE payments are never DRAFT/PENDING (see cancelStandaloneInTx).
      payments: { where: { method: "CREDIT_NOTE", status: { not: "VOID" } } },
    },
    orderBy: { invoiceNumber: "asc" },
  });

/** The one ordinary invoice for all that was taken, a line per pay-out. Another amount than the page showed asks to try again. */
export async function writeCashBillInTx(bill: CashBill): Promise<CashInvoice | null> {
  const { tx, after, tenantId, user, shown, taken, invoiceNumber } = bill;
  const { creditNotes, gateway } = bill.door;
  const amount = sumOf(taken);
  if (shown !== undefined && shown.cash !== amount)
    throw new ConflictException({
      code: API_ERROR_CODES.RETURN_CANCEL_RETRY,
      message: "What was paid out of this credit changed. Check it and try again.",
    });
  if (taken.length === 0 || !tenantId) return null;
  const { customerId } = taken[0];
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
    { gateway, commissionEngine: creditNotes.commissionEngine, tenantId },
    {
      feeInvoiceId: bill.id,
      invoiceNumber,
      customerId,
      issueDate,
      ...orderInvoiceDue(undefined, issueDate, terms.terms, terms.dueDays),
      terms: newInvoiceText(config?.invoiceTerms, null),
      stamp: stampDiscountMode(),
    },
    taken.flatMap((t) =>
      t.outs.map((o) => ({
        ...nsfFeeLineData({}, o.amount),
        description: `${t.inCash ? "Cash" : "Credit"} paid out on ${o.refundedAt.toLocaleDateString("en-US", day)}${lineEnd(numberOf(t.ret))}`,
      })),
    ),
  );
  if (!shown?.older) return { ...invoice, amount };
  const paidFrom = await olderInvoice.payFromOlderInvoiceInTx(
    creditNotes,
    gateway,
    tx,
    after,
    { rets: taken.map((t) => t.ret), tenantId, user },
    shown.older,
    {
      invoiceId: invoice.id,
      invoiceNumber,
      returnNumber: taken.map((t) => numberOf(t.ret)).join(", "),
      amount,
      timeZone: zone,
    },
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
    orderBy: { createdAt: "desc" }, // another return's undo may have billed this one's credit before
    select: { invoice: { select: { id: true, invoiceNumber: true, total: true } } },
  });
  if (!line) return message;
  const { id, invoiceNumber, total } = line.invoice;
  const paidFrom = await olderInvoice.olderInvoiceBehind(tx, id);
  const cashInvoice = { id, invoiceNumber, amount: Number(total), ...(paidFrom && { paidFrom }) };
  return { message, cashInvoice };
}
