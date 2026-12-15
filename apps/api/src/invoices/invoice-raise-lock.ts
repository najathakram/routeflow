import { concurrentUpdateConflict } from "../common/db-locks";
import { creditLockApplies, lockCreditInTx, type CreditCheck } from "../orders/credit-sites";

/**
 * W-2009 (W-1963 C3, Q5): the `customer-credit` xact lock of an issued plain invoice's raise, taken before any row lock
 * (the Order and Invoice rows; the edit runs READ COMMITTED, so the xact form). Keyed on the customer read inside the
 * transaction; only Block with a limit takes it (`lockCreditInTx`), so every other mode runs the statements it ran before.
 * The status is NOT read here (a pre-lock status can be stale: a draft sent before the row lock is judged). Returns the
 * customer the raise is keyed on whenever the lock applies to the mode (held or not), else null.
 */
export async function lockRaiseCredit(
  tx: unknown,
  check: CreditCheck,
  tenantId: string | null | undefined,
  inv: { customerId: string; orderId?: string | null },
): Promise<string | null> {
  if (!check || inv.orderId || !creditLockApplies("invoice.raise", check)) return null;
  await lockCreditInTx(tx, "invoice.raise", check, { tenantId, customerId: inv.customerId });
  return inv.customerId;
}

/** After the Invoice row lock: if a customer move landed between the key's read and the row lock (locked or not, a limit may have arrived), the retryable conflict. */
export function assertRaiseKeyCurrent(lockedFor: string | null, liveCustomerId: string): void {
  if (lockedFor && lockedFor !== liveCustomerId)
    throw concurrentUpdateConflict("CREDIT_CUSTOMER_MOVED");
}
