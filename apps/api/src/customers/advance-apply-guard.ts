import { ConflictException } from "@nestjs/common";
import { roundMoney, toCents } from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { disputeFlagOf } from "../collections/dispute-flags";
import { assertAllocationBasis, freshAllocationBalance } from "../invoices/allocation-guard";

/**
 * W-1491 P3 (D10, D11): what the caller saw, checked INSIDE the apply's lock and transaction, before any write.
 * - `seenBalance`: the invoice balance the screen showed; any other fresh balance is 409 ALLOCATION_BALANCE_CHANGED.
 * - `exact`: the amount is applied whole or not at all (never clamped to the advance or the invoice's capacity).
 * - `refuseDisputed`: an invoice with an open dispute is 409 MATCH_INVOICE_DISPUTED.
 */
export interface AdvanceApplyGuard {
  seenBalance?: number;
  exact?: boolean;
  refuseDisputed?: boolean;
}

/** Throws a coded 409 and writes nothing; the caller's transaction rolls back. */
export function assertAdvanceApplyGuard(
  guard: AdvanceApplyGuard | undefined,
  facts: {
    amount: number | undefined;
    advance: { balance: unknown };
    invoice: Parameters<typeof freshAllocationBalance>[0] & {
      id: string;
      invoiceNumber: string;
      followUpState?: { disputeOpenedAt: Date | null; disputeReason: string | null } | null;
    };
    /** `remainingCapacity(...)`: the DRAFT-inclusive room left on the invoice. */
    capacity: number;
  },
): void {
  if (!guard) return;
  const { advance, invoice, capacity, amount } = facts;
  if (guard.refuseDisputed && disputeFlagOf(invoice).dispute)
    throw new ConflictException({
      code: API_ERROR_CODES.MATCH_INVOICE_DISPUTED,
      message: `Invoice ${invoice.invoiceNumber} is in dispute. Nothing was applied.`,
    });
  if (guard.exact && amount != null && toCents(Number(advance.balance)) < toCents(amount))
    throw new ConflictException({
      code: API_ERROR_CODES.ADVANCE_BALANCE_CHANGED,
      message: "This advance changed since it was shown. Nothing was applied.",
      balance: roundMoney(Number(advance.balance)),
    });
  if (guard.seenBalance != null)
    assertAllocationBasis("SEEN_MATCHES", [
      {
        invoiceId: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        amount: amount ?? 0,
        seenBalance: guard.seenBalance,
        balance: freshAllocationBalance(invoice),
      },
    ]);
  if (guard.exact && amount != null && toCents(capacity) < toCents(amount))
    throw new ConflictException({
      code: API_ERROR_CODES.ADVANCE_APPLY_SHORT,
      message: `Invoice ${invoice.invoiceNumber} has less room than shown. Nothing was applied.`,
      capacity: roundMoney(capacity),
    });
}
