import { roundMoney } from "@routeflow/pricing";
import type { DayCloseTotals } from "@routeflow/types";
import { refundTenderOfColumn } from "../../../returns/refund-tender";
import { groupWindowPayments } from "../window-payment-groups";
import {
  REFUND_METHOD_EXTERNAL,
  foldSummary,
  type PaidAggregate,
  type PaymentGroup,
  type SalesAggregate,
  type WindowReturn,
} from "../counter-sale-today";

/**
 * Counter day close: the PURE half. The Today's-sales fold (`foldSummary`) over a close window, with the till-cash rules applied:
 * a payment is TILL money only when it is a counter tender row (`isCounterTenderRow`, the one predicate the void shares, told the
 * order's kind: a counter sale's ungrouped row, or a POS-mode pickup hand-over's own-group row); a
 * payment on a counter invoice that is not (an office or driver payment, a deposited check) is shown apart as `notAtTill` and
 * never enters the expected cash. Store-credit applications are not money in. A refund with no recorded tender is never cash.
 */

/**
 * One PAID payment read in the window, with the invoice's order id and the order's kind (the predicate's arguments). The facts read
 * a counter sale's payments AND a POS-mode pickup hand-over's tender (a non-counter order's row carrying its pickup group id).
 */
export interface WindowPayment {
  amount: unknown;
  method: string;
  status: string;
  paymentGroupId?: string | null;
  checkStatus?: string | null;
  invoice?: { orderId: string | null; order?: { counterSale: boolean | null } | null } | null;
}

/** What the window's queries returned; `foldDayClose` is the only thing that reads it. */
export interface WindowFacts {
  sales: SalesAggregate;
  payments: readonly WindowPayment[];
  paidOnSales: PaidAggregate;
  returns: readonly WindowReturn[];
  /** CASH credit payouts (SA-1552) of this register in the window; absent = none */
  cashPayouts?: number;
}

export interface DayCloseFold {
  totals: DayCloseTotals;
  /** CASH taken at the till in the window (before the float) */
  tillCash: number;
  /** CASH refunds and credit payouts paid out of the drawer in the window */
  cashRefunds: number;
}

export function foldDayClose(facts: WindowFacts): DayCloseFold {
  // ONE classification, shared with Today's sales (window-payment-groups.ts): tender, credit application, or notAtTill
  const grouped = groupWindowPayments(facts.payments);
  const { notAtTill } = grouped;
  const handOverCount = grouped.handOver.count;
  const handOverCash = grouped.handOver.cash;
  const payments: PaymentGroup[] = [...grouped.byMethod].map(([method, amount]) => ({
    method,
    _sum: { amount },
  }));
  const summary = foldSummary({
    sales: facts.sales,
    payments,
    paidOnSales: facts.paidOnSales,
    returns: facts.returns,
  });
  const unknownTenderCount = facts.returns.filter(
    (r) =>
      r.refundMethod === REFUND_METHOD_EXTERNAL && refundTenderOfColumn(r.refundTender) == null,
  ).length;
  const cashPayouts = facts.cashPayouts ?? 0;
  const totals: DayCloseTotals = {
    salesCount: summary.sales.count,
    salesTotal: summary.sales.total,
    moneyIn: summary.moneyIn,
    refunds: { ...summary.refunds, unknownTenderCount },
    ...(cashPayouts > 0 ? { creditPayoutCash: cashPayouts } : {}),
    storeCreditUsed: summary.storeCreditUsed,
    storeCreditIssued: summary.storeCreditIssued,
    onAccount: summary.onAccount,
    netCollected: summary.netCollected,
    notAtTill,
    handOver: { count: handOverCount, cash: handOverCash },
  };
  return {
    totals,
    tillCash: totals.moneyIn.cash,
    cashRefunds: roundMoney(totals.refunds.cash + cashPayouts),
  };
}

/** `expected = openingFloat + till cash - cash refunds`, to the cent. */
export function expectedCashOf(
  openingFloat: number,
  fold: Pick<DayCloseFold, "tillCash" | "cashRefunds">,
) {
  return roundMoney(openingFloat + fold.tillCash - fold.cashRefunds);
}
