import { InvoiceStatus } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import type { ChannelPrincipal } from "../selling-restrictions/selling-restrictions.core";
import {
  assertCreditAtEnforcementPoint,
  assertWithinCreditLimit,
  creditEnforcementMode,
  isCreditLimitCheckEnabled,
  type CreditEnforcementDeps,
  type CreditLimitCheckDeps,
} from "../orders/credit-limit-guard";
import { invoiceBalance } from "./credit-exposure";

/**
 * C-2 / B-5a (owner box 1 = A, Lens ruling 12-01): the customer's credit limit on a PLAIN invoice (no order), through the
 * order path's ONE guard (`orders/credit-limit-guard.ts`) and its two entry points as they are. No second formula: the
 * exposure is read only through `loadCreditExposure`.
 *
 * - Issue (DRAFT -> sent) is the order-CREATE enforcement point (`assertCreditAtEnforcementPoint`), under the same
 *   mode (`credit.limitMode`): unset or off = not judged, watch = log only, block = 409.
 * - A money edit that RAISES an issued plain invoice's total is the order-EDIT guard (`assertWithinCreditLimit`), judged
 *   whenever `isCreditLimitCheckEnabled` says so, like `updateOrderItems`.
 *
 * An order-linked invoice is never judged here: its order was judged at create, edit and delivery (IF-1S PR 3 routes an
 * order-linked raise through the order's edit guard; the max rule makes a raw raise over-judge it).
 */

/**
 * Judge a plain invoice's issue. Called by `send()` and by `deliverEmail()` with its fast guards, BEFORE the PDF and the
 * email (Lens fix 1). Outside any transaction, like an order create (the guard's known limit: no customer lock). The
 * switch is read first, so a tenant that never set it pays that one read. The draft is an unbacked draft, so the exposure
 * does not count it; it is projected at the exposure's own `invoiceBalance` (total less non-VOID payments: a deposit
 * taken on the draft).
 */
export async function assertPlainInvoiceSendCredit(
  deps: CreditEnforcementDeps,
  inv: { id: string; status: unknown; orderId?: string | null },
  principal?: ChannelPrincipal | null,
): Promise<void> {
  if (inv.status !== InvoiceStatus.DRAFT || inv.orderId) return;
  const tenantId = deps.prisma.getTenantId();
  if (!tenantId) return;
  try {
    if ((await creditEnforcementMode(deps, tenantId, "invoice")) === "OFF") return;
  } catch {
    return; // unreadable: the enforcement point below reads it again and logs it as off
  }
  const row: {
    customerId: string;
    total: unknown;
    payments: { amount: unknown; status: string }[];
  } | null = await deps.prisma.forTenant().invoice.findFirst({
    where: { id: inv.id },
    select: { customerId: true, total: true, payments: { select: { amount: true, status: true } } },
  });
  if (!row) return;
  // The exposure's own balance (total less non-VOID payments), so the draft is judged as it will be counted once sent.
  const projectedTotal = roundMoney(Math.max(0, invoiceBalance(row)));
  await assertCreditAtEnforcementPoint(deps, {
    tenantId,
    customerId: row.customerId,
    projectedTotal,
    action: "invoice",
    principal,
  });
}

/** Resolved BEFORE the edit's transaction (pool-starvation rule): does the raise check run for this save. */
export async function issuedEditCreditCheck(
  /** A thunk: a DRAFT save never builds the deps (nor reads anything). */
  deps: () => CreditLimitCheckDeps,
  mode: string,
): Promise<boolean> {
  return mode === "ISSUED" && (await isCreditLimitCheckEnabled(deps()));
}

/**
 * Judge an issued plain invoice's raise, inside the edit's transaction, under the invoice row lock. The issued invoice is
 * already counted at its stored balance (a PAID one not at all), so the raise alone is what this edit adds to what the
 * customer owes. Lowering or keeping the total is never judged.
 */
export async function assertIssuedRaiseCredit(
  tx: unknown,
  inv: { customerId: string; orderId?: string | null; total: unknown },
  enabled: boolean | undefined,
  newTotal: number | undefined,
): Promise<void> {
  if (!enabled || inv.orderId || newTotal === undefined) return;
  const raise = roundMoney(newTotal - Number(inv.total));
  if (raise <= 0) return;
  await assertWithinCreditLimit(tx, inv.customerId, null, raise, true, { action: "edit" });
}
