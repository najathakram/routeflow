import { OrderStatus } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import type { CreditEnforcementDeps } from "../orders/credit-limit-guard";
import { assertCreditKeyCurrent, judgeCreditPoint, type CreditHold } from "../orders/credit-sites";
import { putBackOrdered } from "../orders/kept-counts";
import { lockReturnCustomersOf } from "../returns/return-customer-lock";

/** What the reopen's transaction runs for credit (the lock is taken in `inTx`, the key re-checked after the row locks). */
export interface StopReopenCredit {
  inTx(tx: unknown, orderIds: readonly string[]): Promise<void>;
  keysCurrent(tx: unknown): Promise<void>;
}

/**
 * W-2191: reopening a stop returns a REFUSED order to CONFIRMED, the same revival as Deliver again, so it is a take site
 * (`stop.reopen`). One judgement per customer (the sum of its revived orders, one order = that order's fresh total), judged
 * before the transaction in customer-id order; under Block with a limit the hold's `inTx` runs after the returns lock and
 * before every row lock. A reopen that revives no REFUSED order judges nothing.
 */
export async function reopenStopCredit(
  deps: CreditEnforcementDeps,
  orders: { id: string; customerId: string; total: unknown; status: string }[],
  user: JwtPayload,
): Promise<StopReopenCredit | undefined> {
  const byCustomer = new Map<string, { id: string; total: unknown }[]>();
  for (const o of orders.filter((x) => x.status === OrderStatus.REFUSED)) {
    const back = await putBackOrdered(deps.prisma.forTenant(), o.id, true); // W-2900: its worth once it is open
    byCustomer.set(o.customerId, [...(byCustomer.get(o.customerId) ?? []), { ...o, ...back }]);
  }
  if (byCustomer.size === 0) return undefined;
  const holds: CreditHold[] = [];
  for (const customerId of [...byCustomer.keys()].sort()) {
    const group = byCustomer.get(customerId)!;
    const ids = group.map((o) => o.id).sort();
    await judgeCreditPoint("stop.reopen", deps, {
      customerId,
      projectedTotal: roundMoney(group.reduce((s, o) => s + Number(o.total), 0)),
      excludeOrderId: group.length === 1 ? group[0].id : null,
      // A group of 2+ is filed against its first order (sorted), the rest named in meta, so Watch never loses the row.
      ...(group.length > 1 && {
        entity: { type: "Order" as const, id: ids[0] },
        orderIds: ids.slice(1),
        ref: ids.join(","), // a group's key is its ids, so an earlier single reopen of the first order never hides it
      }),
      principal: user,
      lock: (h) => holds.push(h),
      tenantId: deps.prisma.getTenantId(),
    });
  }
  if (holds.length === 0) return undefined;
  const keys = [...byCustomer.entries()].flatMap(([c, g]) => g.map((o) => [o.id, c] as const));
  return {
    async inTx(tx, orderIds) {
      await lockReturnCustomersOf(tx as never, orderIds); // the returns lock stays ahead of customer-credit
      for (const h of holds) await h.inTx(tx);
    },
    async keysCurrent(tx) {
      for (const [orderId, customerId] of keys)
        await assertCreditKeyCurrent(tx, orderId, customerId);
    },
  };
}
