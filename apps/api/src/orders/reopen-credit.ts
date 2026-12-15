import { OrderStatus } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import type { CreditHold } from "./credit-sites";
import type { OrdersService } from "./orders.service";

/**
 * W-1963 C4: reopening a CANCELLED order revives its full value, so it is a take site (`order.reopen`). Judged before the
 * transaction (the cheap early refusal); under Block with a limit it hands back the hold whose `inTx` the reopen's READ
 * COMMITTED transaction runs as its FIRST statement, before the Order row lock. A cancelled DRAFT comes back as a DRAFT
 * and takes no credit: it is judged at its promotion.
 */
export async function reopenCreditHold(
  svc: Pick<OrdersService, "creditGate">,
  order: { id: string; customerId: string; total: unknown },
  target: OrderStatus,
  user?: JwtPayload,
): Promise<CreditHold | undefined> {
  if (target === OrderStatus.DRAFT) return undefined;
  let hold: CreditHold | undefined;
  await svc.creditGate("order.reopen", {
    customerId: order.customerId,
    projectedTotal: roundMoney(Number(order.total)),
    excludeOrderId: order.id,
    principal: user,
    lock: (h) => (hold = h),
  });
  return hold;
}
