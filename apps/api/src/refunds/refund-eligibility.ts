import { BadRequestException, ConflictException } from "@nestjs/common";
import { PaymentMethod } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { assertCreditCustomerNotWalkIn } from "../credit-notes/walk-in-credit-guard";
import {
  advanceRemaining,
  creditNoteRemaining,
  loadAdvanceSpendability,
} from "../customers/available-credit";
import { isReversedAdvance } from "../customers/advance-balance-write";
import { loadInvoiceRefundState, refundSourcesRefusal } from "../returns/inline-return-refund";

/**
 * SA-1552 PR1: the ONE predicate "may this credit be paid out, and for how much". It reads only what already answers each
 * part and copies no rule: the walk-in refusal (`assertCreditCustomerNotWalkIn`), the C1 spendability read
 * (`loadAdvanceSpendability`, so a frozen, unconfirmed or voided receipt's credit is never offered), the credit
 * remainders (`advanceRemaining`, `creditNoteRemaining`) and the SA-727 invoice rule (`refundSourcesRefusal`). It takes
 * no lock: the writer calls it under the source row's lock, so what it reads is what the write then changes.
 */

/** The tenders of a credit payout: recorded only, no processor call. Never CREDIT_NOTE or ADVANCE (the table's CHECK). */
export type RefundCreditTender = Exclude<PaymentMethod, "CREDIT_NOTE" | "ADVANCE">;
export const REFUND_CREDIT_TENDERS = Object.values(PaymentMethod).filter(
  (m): m is RefundCreditTender => m !== "CREDIT_NOTE" && m !== "ADVANCE",
);

export type RefundSource =
  | {
      kind: "ADVANCE";
      row: {
        id: string;
        customerId: string;
        amount: unknown;
        balance: unknown;
        reference: string | null;
        sourcePaymentId: string | null;
      };
    }
  | {
      kind: "CREDIT_NOTE";
      row: {
        id: string;
        customerId: string;
        invoiceId: string | null;
        status: string;
        amount: unknown;
        amountUsed: unknown;
        expiresAt: Date | null;
      };
    };

const notAvailable = (message: string) =>
  new ConflictException({ code: API_ERROR_CODES.REFUND_NOT_AVAILABLE, message });
const tooMuch = () =>
  new BadRequestException({
    code: API_ERROR_CODES.REFUND_REQUEST_INVALID,
    reason: "AMOUNT_ABOVE_CREDIT",
    message: "That is more than this credit was ever worth. Nothing was changed.",
  });
export const refundCreditChanged = () =>
  new ConflictException({
    code: API_ERROR_CODES.REFUND_CREDIT_CHANGED,
    message:
      "This credit changed since the payout was asked for (spent, paid out, frozen, voided or expired). Nothing was changed.",
  });

/**
 * Throws the coded refusal, or returns whether an approver must decide (a note with no invoice always does). `db` is the
 * caller's tenant-scoped transaction, after the source row lock.
 */
export async function assertRefundEligible(
  db: any,
  input: { source: RefundSource; amount: number; now: Date },
): Promise<{ needsApproval: boolean }> {
  const { source, now } = input;
  const amount = roundMoney(input.amount);
  await assertCreditCustomerNotWalkIn(db, source.row.customerId);
  if (source.kind === "ADVANCE") {
    const { row } = source;
    if (isReversedAdvance(row))
      throw notAvailable(
        "This credit is frozen or reversed, so it cannot be paid out. Nothing was changed.",
      );
    if (!(await loadAdvanceSpendability(db, [row])).spendable(row))
      throw notAvailable(
        "This credit comes from a payment that is not confirmed, so it cannot be paid out. Nothing was changed.",
      );
    if (amount > roundMoney(Number(row.amount))) throw tooMuch();
    if (amount > advanceRemaining(row)) throw refundCreditChanged();
    return { needsApproval: false };
  }
  const { row } = source;
  if (row.status === "VOID" || (row.expiresAt && new Date(row.expiresAt) <= now))
    throw notAvailable(
      "This credit note is void or expired, so it cannot be paid out. Nothing was changed.",
    );
  if (amount > roundMoney(Number(row.amount))) throw tooMuch();
  if (amount > creditNoteRemaining(row, now)) throw refundCreditChanged();
  if (!row.invoiceId) return { needsApproval: true };
  const refusal = refundSourcesRefusal(
    await loadInvoiceRefundState(db, { invoiceIds: [row.invoiceId], complete: true }),
  );
  if (refusal) throw refusal;
  return { needsApproval: false };
}
