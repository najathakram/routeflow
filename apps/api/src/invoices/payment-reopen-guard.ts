import { ConflictException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { NOT_REVERSED_ADVANCE_WHERE, REVERSED_SUFFIX } from "../customers/advance-balance-write";

/**
 * W-1503 H-3 M2 (decision.md Amendment 1 part 2): voiding a route stop's last confirmed door payment reverses the stop's
 * at-door over-collection advance (`RUN:<run>:STOP:<stop>` gets REVERSED_SUFFIX). A later move of that payment out of
 * VOID would bring the money back without re-booking the advance, so EVERY move out of VOID is refused while the
 * invoice's order is on a run stop that has a reversed advance. No run stop, or no reversed advance: nothing to refuse.
 * W-1899: the same refusal when the row is given and an advance sourced to its group (or to the row) was reversed, because
 * a staff void or a bounce took that credit back: reopening the row would bring the receipt's money back without it.
 * Called inside updatePayment's tx, under the Invoice lock, after the bounced-final rule and before any write.
 */
export async function assertReopenKeepsRunAdvance(
  tx: any,
  orderId: string | null | undefined,
  payment?: { id: string; paymentGroupId?: string | null },
) {
  const stopReversed = orderId ? await runAdvanceReversed(tx, orderId) : false;
  const creditReversed = !stopReversed && !!payment && (await keptCreditReversed(tx, payment));
  if (!stopReversed && !creditReversed) return;
  throw new ConflictException({
    code: API_ERROR_CODES.PAYMENT_REOPEN_ADVANCE_REVERSED,
    message: stopReversed
      ? "This payment's route stop had its over-collection reversed when it was voided, so it can't be reopened. Record the payment again."
      : "The credit this payment left was taken back when it was voided, so it can't be reopened. Record the receipt again.",
  });
}

/** Is the order's run stop's at-door over-collection advance reversed? */
async function runAdvanceReversed(tx: any, orderId: string): Promise<boolean> {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: { routeRunId: true, routeRunStopId: true },
  });
  if (!order?.routeRunId || !order.routeRunStopId) return false;
  const reversed = await tx.advancePayment.findFirst({
    where: { reference: `RUN:${order.routeRunId}:STOP:${order.routeRunStopId}${REVERSED_SUFFIX}` },
    select: { id: true },
  });
  return !!reversed;
}

/** The ids of the rows of this payment's receipt: its whole group, or the row alone. */
export async function receiptPaymentIds(
  tx: any,
  payment: { id: string; paymentGroupId?: string | null },
): Promise<string[]> {
  if (!payment.paymentGroupId) return [payment.id];
  const rows: Array<{ id: string }> = await tx.invoicePayment.findMany({
    where: { paymentGroupId: payment.paymentGroupId },
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

/** Does credit this row's receipt left (an advance sourced to its group, or to the row alone) still stand? */
export async function receiptStillHoldsCredit(
  tx: any,
  payment: { id: string; paymentGroupId?: string | null },
): Promise<boolean> {
  const ids = await receiptPaymentIds(tx, payment);
  const kept = await tx.advancePayment.findFirst({
    where: { sourcePaymentId: { in: ids }, ...NOT_REVERSED_ADVANCE_WHERE },
    select: { id: true },
  });
  return !!kept;
}

/** Is an advance sourced to this row's receipt (its group, or the row alone) reversed? */
async function keptCreditReversed(
  tx: any,
  payment: { id: string; paymentGroupId?: string | null },
): Promise<boolean> {
  const ids = await receiptPaymentIds(tx, payment);
  const reversed = await tx.advancePayment.findFirst({
    where: { sourcePaymentId: { in: ids }, reference: { endsWith: REVERSED_SUFFIX } },
    select: { id: true },
  });
  return !!reversed;
}
