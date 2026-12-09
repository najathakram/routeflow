import {
  OVERPAID_EPSILON,
  splitConfirmed,
  type ConfirmablePaymentRow,
} from "./payment-confirmation";
import { roundMoney } from "./pricing";

/**
 * W-1884: what was paid in cash beyond `total` and is not yet credited by a memo made from this invoice. The ONE copy of
 * the formula; the issued-edit preview and the credit-note create both call it.
 *
 *   room = max(0, roundMoney(cash - sum(own memos) - total)), 0 within OVERPAID_EPSILON
 *
 * `cash` is the house cash-only basis (`splitConfirmed().cash`, as `overpaidByOf`): a credit-note or advance application
 * is re-settled or un-applied, never credited again. `ownNotes` are the non-void credit notes whose source invoice this
 * is (applied anywhere, unapplied or expired all count). With no own notes it equals `overpaidByOf(total, cash)`.
 */
export function uncreditedExcess(a: {
  payments: ReadonlyArray<ConfirmablePaymentRow> | null | undefined;
  total: number | string;
  ownNotes: ReadonlyArray<{ amount: number | string }>;
}): number {
  const { cash } = splitConfirmed(a.payments);
  const credited = roundMoney(a.ownNotes.reduce((sum, n) => sum + Number(n.amount), 0));
  const room = roundMoney(cash - credited - Number(a.total));
  return room > OVERPAID_EPSILON ? room : 0;
}
