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

/**
 * Every save first forgets the earlier figure, so a later overpayment can't be offered under it. Kept only when this save made
 * credit on THIS invoice (never a sibling's) and `before` was read (null = unread: older credit must never be offered).
 */
export function rememberSavedCredit(
  invoiceId: string,
  customerId: string,
  before: string[] | null,
  saved:
    | { invoicesRestated?: ReadonlyArray<Pick<InvoiceRestated, "invoiceId" | "creditCreated">> }
    | undefined,
): void {
  const amount = roundMoney(
    saved?.invoicesRestated?.find((r) => r.invoiceId === invoiceId)?.creditCreated ?? 0,
  );
  try {
    sessionStorage.removeItem(keyOf(invoiceId));
    if (before && amount > 0)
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

/**
 * This save's own credit still to give back: new since `before`, made from this invoice's payments, and only while their
 * ORIGINAL amounts add up to exactly what the save made (anything else is not this save's credit alone).
 */
export function creditBackSources<
  T extends { id: string; amount: number; balance: number; sourcePaymentId?: string | null },
>(advances: readonly T[], paymentIds: readonly string[], memo: CreditBackMemo): T[] {
  const mine = advances.filter(
    (a) =>
      !memo.before.includes(a.id) && !!a.sourcePaymentId && paymentIds.includes(a.sourcePaymentId),
  );
  const made = roundMoney(mine.reduce((t, a) => t + Number(a.amount), 0));
  return made === memo.amount ? mine.filter((a) => Number(a.balance) > 0) : [];
}
