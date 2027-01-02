import { remainingCapacity, roundMoney } from "@routeflow/pricing";
import { REAL_INVOICE_STATUSES } from "../common/invoiced-sales";
import {
  NOT_REVERSED_ADVANCE_WHERE,
  debitAdvanceBalanceInTx,
} from "../customers/advance-balance-write";
import { filterAvailableAdvances } from "../customers/available-credit";
import { hasOpenReviewBlock } from "../orders/offline/order-review-gate";
import { MONEY_SELECT, restatusInTx } from "./excess-to-credit";
import {
  createPaymentRowInTx,
  recorderOf,
  type PaymentRecorder,
  type RecorderUser,
} from "./payment-row-writer";

/**
 * W-2591: the credit an invoice's own cuts made and nobody spent yet, oldest money first. Two facts name it: it is sourced
 * to one of this invoice's payments, and its `customer-credit.created` row names this invoice AND its order. Only a cut
 * writes both (`moveInvoiceExcessToCreditInTx`); an overpayment kept when the payment was recorded names no order, so it
 * stays the customer's. Never a reversed credit, nor one whose payment is not confirmed.
 */
async function ownCreditOf(
  tx: any,
  tenantId: string | null,
  inv: { id: string; orderId: string; customerId: string; payments: Array<{ id: string }> },
): Promise<Array<{ id: string; balance: unknown; sourcePaymentId: string | null }>> {
  const sourced = await tx.advancePayment.findMany({
    where: {
      customerId: inv.customerId,
      sourcePaymentId: { in: inv.payments.map((p) => p.id) },
      balance: { gt: 0 },
      ...NOT_REVERSED_ADVANCE_WHERE,
    },
    orderBy: [{ receivedAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  });
  if (sourced.length === 0) return [];
  const made: Array<{ entityId: string | null }> = await tx.auditLog.findMany({
    where: {
      tenantId,
      action: "customer-credit.created",
      entityId: { in: sourced.map((a: { id: string }) => a.id) },
      AND: [
        { meta: { path: ["refs"], array_contains: [{ type: "Invoice", id: inv.id }] } },
        { meta: { path: ["refs"], array_contains: [{ type: "Order", id: inv.orderId }] } },
      ],
    },
    select: { entityId: true },
  });
  const ids = new Set(made.map((r) => r.entityId));
  return filterAvailableAdvances(
    tx,
    sourced.filter((a: { id: string }) => ids.has(a.id)),
  );
}

/**
 * The invoice's total went up by `raise`: its own unspent credit pays the rise, before anything shows as due. In the
 * edit's transaction, under the invoice lock it holds; the debit re-checks each balance under its own row lock, so a
 * credit spent meanwhile refuses the save instead of being spent twice. Null: nothing was used.
 */
export async function useOwnCreditInTx(
  tx: any,
  ctx: { user: RecorderUser; tenantId: string | null; timeZone: string | null },
  invoiceId: string,
  raise: number,
): Promise<{ used: number; status: string } | null> {
  const inv = await tx.invoice.findUnique({
    where: { id: invoiceId },
    select: { ...MONEY_SELECT, payments: true },
  });
  if (!inv?.orderId || REAL_INVOICE_STATUSES.notIn.includes(inv.status)) return null;
  const want = Math.min(raise, remainingCapacity(Number(inv.total), inv.payments));
  if (!(want >= 0.01)) return null;
  const own = await ownCreditOf(tx, ctx.tenantId, inv);
  if (own.length === 0) return null;
  return drawCreditsInTx(tx, inv, own, want, recorderOf(ctx.user, "STAFF"), ctx.timeZone);
}

/** These credits pay the invoice in their order, each down to its `balance`, up to `want`. Null: nothing was used. */
export async function drawCreditsInTx(
  tx: any,
  inv: Parameters<typeof restatusInTx>[1] & { orderId: string | null },
  credits: ReadonlyArray<{ id: string; balance: unknown }>,
  want: number,
  by: PaymentRecorder,
  timeZone: string | null,
): Promise<{ used: number; status: string } | null> {
  if (inv.orderId && (await hasOpenReviewBlock(tx, inv.orderId))) return null; // a price to review: no money moves yet
  let left = want;
  for (const credit of credits) {
    const amount = roundMoney(Math.min(left, Number(credit.balance)));
    if (!(amount >= 0.01)) break;
    const row = await createPaymentRowInTx(
      tx,
      {
        invoiceId: inv.id,
        amount,
        method: "ADVANCE",
        advancePaymentId: credit.id,
        reference: `AP-${credit.id.slice(0, 8)}`,
      },
      by,
    );
    await debitAdvanceBalanceInTx(tx, credit.id, amount, {
      refs: [
        { type: "Invoice", id: inv.id },
        { type: "InvoicePayment", id: row.id },
      ],
      reason: `$${roundMoney(amount).toFixed(2)} of this invoice's credit was used`,
    });
    left = roundMoney(left - amount);
  }
  return { used: roundMoney(want - left), status: await restatusInTx(tx, inv, timeZone) };
}
