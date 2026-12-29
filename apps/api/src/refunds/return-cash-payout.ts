import { Logger } from "@nestjs/common";
import { withKeptCreditLock } from "../invoices/kept-credit-undo";
import type { PrismaService } from "../prisma/prisma.service";
import { cashRoomOf } from "../returns/cash-refund-cap";
import { lockCounterClose } from "../returns/counter-close-lock";
import { lockRefundOrders } from "../returns/inline-return-refund";
import { returnCashKey } from "./refund-reader";
import { recordRefundInTx, type RecordRefundInput } from "./refund-writer";

/**
 * W-3198: a cash refund larger than the sale's cash is one credit memo, and the cash that is left is paid out of it here, right
 * after the mint. Returns what was paid: 0 when it can't be written (the day closed, the credit was spent), so all of it stays
 * store credit and the answer says so.
 */
export async function payReturnCash(
  prisma: PrismaService,
  returnId: string,
  input: Pick<
    RecordRefundInput,
    "tenantId" | "customerId" | "sourceId" | "amount" | "registerKey" | "requestedById"
  > & { orderId: string },
): Promise<number> {
  const { tenantId, orderId, registerKey } = input;
  if (!input.amount) return 0;
  try {
    return await withKeptCreditLock(input.customerId, () =>
      prisma.tenantTransaction(async (tx: any) => {
        if (registerKey) await lockCounterClose(tx, tenantId, registerKey);
        await lockRefundOrders(tx, tenantId, [orderId]);
        const left = (await cashRoomOf(tx, tenantId, returnId, [orderId])).get(orderId) ?? 0;
        const paid = await recordRefundInTx(tx, {
          ...input,
          sourceKind: "CREDIT_NOTE",
          amount: Math.min(input.amount, left),
          tender: "CASH",
          reason: "Cash part of a return's refund",
          idempotencyKey: returnCashKey(returnId, orderId),
          threshold: 0,
          selfApprove: true,
        });
        return paid.amount;
      }),
    );
  } catch (err) {
    new Logger("payReturnCash").warn(
      `No cash recorded for return ${returnId}, all of it is store credit: ${(err as Error)?.message}`,
    );
    return 0;
  }
}
