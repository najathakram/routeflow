import { roundMoney } from "@routeflow/pricing";
import type { InvoiceRestated } from "@routeflow/types";

/** W-2603: what a save that made customer credit leaves behind, for "Give back $X" on the invoice (this tab only). */
export interface CreditBackMemo {
  customerId: string;
  /** The customer's advance ids from before the save: none of them is this save's credit. */
  before: string[];
  amount: number;
}

const keyOf = (invoiceId: string) => `rf:credit-back:${invoiceId}`;

/** `before` null = the advances were never read, so nothing is kept: older credit must never be offered. */
export function rememberSavedCredit(
  invoiceId: string,
  customerId: string,
  before: string[] | null,
  saved: { invoicesRestated?: ReadonlyArray<Pick<InvoiceRestated, "creditCreated">> } | undefined,
): void {
  const amount = roundMoney(
    (saved?.invoicesRestated ?? []).reduce((t, r) => t + (r.creditCreated ?? 0), 0),
  );
  if (!before || !(amount > 0)) return;
  try {
    sessionStorage.setItem(keyOf(invoiceId), JSON.stringify({ customerId, before, amount }));
  } catch {
    // Storage blocked: no shortcut button; the credit is still refundable from the customer's page.
  }
}

export function readCreditBack(invoiceId: string): CreditBackMemo | null {
  try {
    return JSON.parse(sessionStorage.getItem(keyOf(invoiceId)) ?? "null");
  } catch {
    return null;
  }
}

/** This save's own credit still to give back: new since `before`, made from this invoice's payments, never more than the save made. */
export function creditBackSources<
  T extends { id: string; balance: number; sourcePaymentId?: string | null },
>(advances: readonly T[], paymentIds: readonly string[], memo: CreditBackMemo): T[] {
  const mine = advances.filter(
    (a) =>
      !memo.before.includes(a.id) &&
      !!a.sourcePaymentId &&
      paymentIds.includes(a.sourcePaymentId) &&
      Number(a.balance) > 0,
  );
  const total = roundMoney(mine.reduce((t, a) => t + Number(a.balance), 0));
  return total > memo.amount ? [] : mine;
}
