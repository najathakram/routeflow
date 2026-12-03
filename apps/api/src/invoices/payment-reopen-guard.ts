import { ConflictException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { REVERSED_SUFFIX } from "../customers/advance-balance-write";

/**
 * W-1503 H-3 M2 (decision.md Amendment 1 part 2): voiding a route stop's last confirmed door payment reverses the stop's
 * at-door over-collection advance (`RUN:<run>:STOP:<stop>` gets REVERSED_SUFFIX). A later move of that payment out of
 * VOID would bring the money back without re-booking the advance, so EVERY move out of VOID is refused while the
 * invoice's order is on a run stop that has a reversed advance. No run stop, or no reversed advance: nothing to refuse.
 * Called inside updatePayment's tx, under the Invoice lock, after the bounced-final rule and before any write.
 */
export async function assertReopenKeepsRunAdvance(tx: any, orderId: string | null | undefined) {
  if (!orderId) return;
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: { routeRunId: true, routeRunStopId: true },
  });
  if (!order?.routeRunId || !order.routeRunStopId) return;
  const reversed = await tx.advancePayment.findFirst({
    where: { reference: `RUN:${order.routeRunId}:STOP:${order.routeRunStopId}${REVERSED_SUFFIX}` },
    select: { id: true },
  });
  if (!reversed) return;
  throw new ConflictException({
    code: API_ERROR_CODES.PAYMENT_REOPEN_ADVANCE_REVERSED,
    message:
      "This payment's route stop had its over-collection reversed when it was voided, so it can't be reopened. Record the payment again.",
  });
}
