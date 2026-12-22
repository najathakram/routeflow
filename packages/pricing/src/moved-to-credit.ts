import { CONFIRMED_STATUS } from "./payment-confirmation";
import { roundMoney } from "./pricing";

/** W-2591: what a payment row reads after an invoice edit or a take-back moved all of it to customer credit. */
export const MOVED_TO_CREDIT_LABEL = "Moved to credit";

/**
 * The words beside a payment shown at 0.00, or null. No payment is recorded at 0.00, so a confirmed one is money that was
 * moved. `status` is left out by the lists that hold confirmed payments only; a void or draft row has its own words.
 */
export function movedToCreditWords(p: { amount: unknown; status?: string | null }): string | null {
  if (p.amount == null || p.amount === "" || (p.status ?? CONFIRMED_STATUS) !== CONFIRMED_STATUS)
    return null;
  return roundMoney(Number(p.amount)) === 0 && Number.isFinite(Number(p.amount))
    ? MOVED_TO_CREDIT_LABEL
    : null;
}
