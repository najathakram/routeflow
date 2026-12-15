import { InvoiceStatus } from "@prisma/client";
import { concurrentUpdateConflict } from "../common/db-locks";
import { lockCreditInTx, type CreditCheck } from "../orders/credit-sites";

/**
 * W-2009 (W-1963 C3, Q5): the `customer-credit` xact lock of an issued plain invoice's raise, the transaction's FIRST statement
 * (before the Order and Invoice row locks; the edit runs READ COMMITTED, so the xact form). Keyed on the customer read inside
 * the transaction; only Block with a limit takes it (`lockCreditInTx`), so every other mode runs the statements it ran before.
 * Returns the customer it locked, or null.
 */
export async function lockRaiseCredit(
  tx: unknown,
  check: CreditCheck,
  tenantId: string | null | undefined,
  inv: { customerId: string; orderId?: string | null; status?: unknown },
): Promise<string | null> {
  if (!check || inv.orderId || inv.status === InvoiceStatus.DRAFT) return null;
  const held = await lockCreditInTx(tx, "invoice.raise", check, {
    tenantId,
    customerId: inv.customerId,
  });
  return held ? inv.customerId : null;
}

/** After the Invoice row lock: if a customer move landed between the lock key's read and the lock, the retryable conflict. */
export function assertRaiseKeyCurrent(lockedFor: string | null, liveCustomerId: string): void {
  if (lockedFor && lockedFor !== liveCustomerId)
    throw concurrentUpdateConflict("CREDIT_CUSTOMER_MOVED");
}
