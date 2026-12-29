import { ConflictException } from "@nestjs/common";
import { roundMoney } from "@routeflow/pricing";
import type { OlderInvoiceChoice, OlderInvoiceNow } from "@routeflow/types";
import type { AfterCommit } from "../common/after-commit";
import { API_ERROR_CODES } from "../common/api-error-codes";
import type { CreditNotesService } from "../credit-notes/credit-notes.service";
import { createAdvanceInTx, debitAdvanceBalanceInTx } from "../customers/advance-balance-write";
import type { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { outsideRows, restatusInTx, sharesOfExcess } from "../invoices/excess-to-credit";
import { OPEN_INVOICE_STATUSES } from "../invoices/invoice-status-sets";
import { paymentAuditActor } from "../invoices/payment-audit";
import { sumConfirmed } from "../invoices/payment-predicates";
import {
  createPaymentRowInTx,
  lowerPaymentAmountInTx,
  recorderOf,
  type RecorderUser,
} from "../invoices/payment-row-writer";
import { resolveRefundInvoiceIds } from "./inline-return-refund";

/**
 * W-3361 PR 1a2: the person may put the balance of an undone, paid-out return on the invoice the goods were sold on. The
 * paid-out money still gets its own invoice; the older one pays it: its payment goes down, the part becomes a credit of that
 * same payment, and the credit pays the new invoice. So the older invoice opens again and its lines never change.
 */

/** A return whose credit was paid out. `items` as they stood before the undo; left out for a "Create Return". */
export interface CashReturn {
  creditNoteId: string;
  items?: Array<{ sourceInvoiceItemId: string | null }>;
}

/** The older invoice, which of its payments would give, and what the page says about it. Null: no invoice to speak of. */
async function lookAtOlderInvoice(
  db: any,
  rets: CashReturn[],
  amount: number,
): Promise<{ choice: OlderInvoiceChoice; inv?: any; shares?: any[] } | null> {
  const [{ creditNoteId, items }] = rets;
  const memo = await db.creditNote.findFirst({
    where: { id: creditNoteId },
    include: { invoice: true },
  });
  const ret = await db.return.findFirst({ where: { creditNoteId } });
  if (!memo || (!items && !ret)) return null;
  const lineIds = rets.flatMap((r) => (r.items ?? []).map((i) => i.sourceInvoiceItemId));
  const { invoiceIds } = await resolveRefundInvoiceIds(
    db,
    items
      ? { kind: "LINES", sourceInvoiceItemIds: lineIds }
      : { kind: "ORDER", orderId: ret.orderId },
  );
  if (invoiceIds.length > 1) return { choice: { invoiceNumber: null, why: "SEVERAL" } };
  const found = items || memo.invoiceId === invoiceIds[0] ? invoiceIds[0] : undefined;
  const inv = found
    ? await db.invoice.findFirst({
        where: { id: found },
        include: { payments: true, order: { include: { routeRun: true } } },
      })
    : memo.invoice;
  if (!inv) return null;
  const { invoiceNumber, status, dueDate } = inv;
  const opensAgain = status === "PAID";
  const closed = !opensAgain && !OPEN_INVOICE_STATUSES.includes(status);
  if (!found || closed || inv.customerId !== memo.customerId)
    return { choice: { invoiceNumber, why: "CLOSED" } };
  const money = await outsideRows(db, found);
  // A driver's run may give: the credit keeps the run's name, so the run still counts it. A till's day is closed on it.
  const plan = sharesOfExcess(inv.order && { ...inv.order, routeRunId: null }, money, amount);
  if ("heldBy" in plan) {
    const enough = "shares" in sharesOfExcess(null, money, amount);
    return { choice: { invoiceNumber, why: enough ? "TILL" : "SHORT" } };
  }
  // What this memo itself paid here is taken off by the undo, so it is owed again too.
  const paid = sumConfirmed(inv.payments.filter((p: any) => p.creditNoteId !== creditNoteId));
  const owes = Math.max(0, roundMoney(Number(inv.total) - paid + amount));
  return {
    choice: { invoiceId: found, invoiceNumber, owes, dueDate, opensAgain },
    inv,
    shares: plan.shares,
  };
}

/** For the previews: the older invoice as a choice, or why only the new invoice is offered. */
export const readOlderInvoice = async (...of: Parameters<typeof lookAtOlderInvoice>) =>
  (await lookAtOlderInvoice(...of))?.choice ?? null;

/**
 * The older invoice pays the new one, in the undo's transaction. Both doors locked it before the memo. Read again here: another
 * invoice or another figure than the page showed asks to try again, with nothing written.
 */
export async function payFromOlderInvoiceInTx(
  { commissionEngine }: Pick<CreditNotesService, "commissionEngine">,
  gateway: RouteFlowGateway,
  tx: any,
  after: AfterCommit,
  ret: { rets: CashReturn[]; tenantId: string; user: RecorderUser },
  asked: { id: string; owes?: number },
  cash: {
    invoiceId: string;
    invoiceNumber: string;
    returnNumber: string;
    amount: number;
    timeZone: string | null;
  },
): Promise<OlderInvoiceNow> {
  const { choice, inv, shares } = (await lookAtOlderInvoice(tx, ret.rets, cash.amount)) ?? {};
  if (!choice || !shares || "why" in choice || inv.id !== asked.id || choice.owes !== asked.owes)
    throw new ConflictException({
      code: API_ERROR_CODES.RETURN_CANCEL_RETRY,
      message: "The older invoice changed. Check it and try again.",
    });
  // On both invoices and in History: else the older one is owed again and nothing says why.
  const reason = `$${roundMoney(cash.amount).toFixed(2)} paid on ${inv.invoiceNumber} was moved to ${cash.invoiceNumber}: credit paid out for ${cash.returnNumber}, and the goods are not back.`;
  const by = recorderOf(ret.user, "STAFF");
  const actor = paymentAuditActor(ret.user);
  const run = inv.order?.routeRun;
  const bill = { type: "Invoice", id: cash.invoiceId };
  for (const { row, amount } of shares) {
    const { id: sourcePaymentId, method, paidAt } = row;
    const left = roundMoney(Number(row.amount) - amount);
    await lowerPaymentAmountInTx(tx, ret.tenantId, actor, row, left, { wholePayment: !left });
    // As the run counts its money (`getRunCashCollections`): it must find the same total afterwards.
    const onRun =
      run && ["CASH", "CHECK"].includes(method) && (!run.startedAt || paidAt >= run.startedAt);
    const credit = await createAdvanceInTx(
      tx,
      {
        customerId: inv.customerId,
        amount,
        balance: amount,
        method,
        reference: onRun ? `RUN:${run.id}:STOP:${inv.order.routeRunStopId}` : row.reference,
        receivedAt: paidAt, // the money arrived then
        sourcePaymentId,
      },
      by,
      // Never the order: `own-credit.ts` would take it for this invoice's own spare credit.
      {
        refs: [
          { type: "InvoicePayment", id: sourcePaymentId },
          { type: "Invoice", id: inv.id },
          bill,
        ],
        reason,
      },
    );
    const reference = `AP-${credit.id.slice(0, 8)}`;
    const used = await createPaymentRowInTx(
      tx,
      { invoiceId: bill.id, amount, method: "ADVANCE", advancePaymentId: credit.id, reference },
      by,
    );
    const refs = [bill, { type: "InvoicePayment", id: used.id }];
    await debitAdvanceBalanceInTx(tx, credit.id, amount, { refs, reason });
  }
  const settle = async (one: any) => {
    const notes = one.notes ? `${one.notes}\n${reason}` : reason;
    await tx.invoice.update({ where: { id: one.id }, data: { notes } });
    const status = await restatusInTx(tx, one, cash.timeZone);
    await commissionEngine.syncInvoiceCommissionSafe(one.id, tx);
    after.defer(gateway).emitInvoiceUpdated(ret.tenantId, {
      invoiceId: one.id,
      invoiceNumber: one.invoiceNumber,
      customerId: one.customerId,
      status,
      total: Number(one.total),
    });
  };
  await settle(inv);
  await settle(await tx.invoice.findFirst({ where: { id: bill.id } }));
  return { invoiceNumber: choice.invoiceNumber, owes: choice.owes };
}

/** For a second undo (the first answer may be lost): the invoice that paid this one, and what it owes now. */
export async function olderInvoiceBehind(tx: any, id: string): Promise<OlderInvoiceNow | null> {
  const use = await tx.invoicePayment.findFirst({
    where: { invoiceId: id, status: "PAID", advancePayment: { sourcePaymentId: { not: null } } },
    include: { advancePayment: true },
  });
  if (!use) return null;
  const source = await tx.invoicePayment.findFirst({
    where: { id: use.advancePayment.sourcePaymentId },
    include: { invoice: { include: { payments: true } } },
  });
  if (!source) return null;
  const { invoiceNumber, total, payments } = source.invoice;
  return { invoiceNumber, owes: Math.max(0, roundMoney(Number(total) - sumConfirmed(payments))) };
}
