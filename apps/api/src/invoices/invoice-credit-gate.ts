import type { ChannelPrincipal } from "../selling-restrictions/selling-restrictions.core";
import type { CreditEnforcementDeps } from "../orders/credit-limit-guard";

/**
 * C-2 / B-5a (owner box 1 = A, Lens ruling 12-01): the customer's credit limit on a PLAIN invoice (no order), through the
 * order path's ONE guard (`orders/credit-limit-guard.ts`) and its two entry points as they are. No second formula: the
 * exposure is read only through `loadCreditExposure`.
 *
 * - Issue (DRAFT -> sent) is the order-CREATE enforcement point (`assertCreditAtEnforcementPoint`), under the same
 *   `credit_limit.enforce_new_orders` switch: absent = off, "dark" = log only, "true" = 409.
 * - A money edit that RAISES an issued plain invoice's total is the order-EDIT guard (`assertWithinCreditLimit`), judged
 *   whenever `isCreditLimitCheckEnabled` says so, like `updateOrderItems`.
 *
 * An order-linked invoice is never judged here: its order was judged at create, edit and delivery (IF-1S PR 3 routes an
 * order-linked raise through the order's edit guard; the max rule makes a raw raise over-judge it).
 */

/** Judge a plain invoice's issue. Called by `send()` and by `deliverEmail()` BEFORE the email goes. */
export async function assertPlainInvoiceSendCredit(
  _deps: CreditEnforcementDeps,
  _inv: { id: string; status: unknown; orderId?: string | null },
  _principal?: ChannelPrincipal | null,
): Promise<void> {
  // C-2 stub: not judged yet.
}

/** Resolved BEFORE the edit's transaction (pool-starvation rule): does the raise check run for this save. */
export async function issuedEditCreditCheck(
  _deps: CreditEnforcementDeps,
  _mode: string,
): Promise<boolean> {
  return false; // C-2 stub
}

/** Judge an issued plain invoice's raise, inside the edit's transaction, under the invoice row lock. */
export async function assertIssuedRaiseCredit(
  _tx: unknown,
  _inv: { customerId: string; orderId?: string | null; total: unknown },
  _enabled: boolean | undefined,
  _newTotal: number | undefined,
): Promise<void> {
  // C-2 stub: not judged yet.
}
