// POS-4b: fixed copy + error classification for the refund-vs-credit choice. Never render
// server text for these errors (apps/web/lib/raw-message-allowlist.json must not grow).
import { fmt } from "@/lib/formatting";
import { cashAndCredit } from "@/lib/refund-toast";
import { API_ERROR_CODES, type InlineRefundTender } from "@routeflow/types";
import { isReadOnlyRefusal, readOnlyRefusalCopy } from "@/lib/read-only-refusal";

export type RefundErrorKind =
  | "changed"
  | "resolved"
  | "resolvedAfterRetry"
  | "forbidden"
  | "readOnly"
  | "needsPaid"
  | "refundedCash"
  | "notRefundable"
  | "paidWithCredit"
  | "exceedsCash"
  | "dayClosed"
  | "saleVoided"
  | "failed";

/** Every kind except "failed" / "exceedsCash" (retry) and "changed" (re-quote, fresh confirm) ends the refund here. */
export const TERMINAL_REFUND_ERRORS: ReadonlySet<RefundErrorKind> = new Set([
  "resolved",
  "resolvedAfterRetry",
  "forbidden",
  "readOnly",
  "needsPaid",
  "refundedCash",
  "notRefundable",
  "paidWithCredit",
  // SA-750r3: the day's close is in force, so Retry would be refused again: store credit, or close and refund on a later date.
  "dayClosed",
  // R-4275: the sale's invoice is gone, so both the refund and store credit would be refused again
  "saleVoided",
]);

export const REFUND_COPY = {
  heading: "How should the money go back to the customer?",
  walkIn: "Walk-in sales can't hold store credit, so refund the money.",
  /** SA-959: a walk-in return never becomes a credit note (the shared walk-in row cannot hold it). When it cannot be
   *  refunded here the dialog says so and offers no take-back; the server's cause replaces this once it sends one. */
  walkInNoRefund: "This sale can't be refunded here. Ask office staff to refund it.",
  failed: "Return recorded. Refund didn't go through. Try again.",
  changed: "The refund amount changed. Check it and confirm again.",
  resolved: "This return is already done. Nothing more was refunded.",
  resolvedAfterRetry:
    "This refund is already recorded. Check the return before handing anything over.",
  forbidden: "You don't have permission to refund this return.",
  /** A READ_ONLY workspace refused the refund: the permission is fine, the workspace is read-only (B4's line). */
  readOnly: readOnlyRefusalCopy(),
  needsPaid:
    "Return recorded. This sale isn't fully paid, so it can't be refunded. Give store credit from the order instead.",
  refundedCash: "This return was already refunded. Nothing more was refunded.",
  notRefundable: "There's nothing to refund on this return.",
  /** F4: a sale paid (partly) with store credit goes back as store credit. */
  paidWithCredit: "Paid with store credit, so it goes back as store credit",
  /** SA-749r2 #9: the cash refund is more than the cash taken for the sale (less cash already refunded). Not terminal: switch the tender. */
  exceedsCash:
    "Return recorded. This sale has less cash left than that. Check Refund by and retry, or give store credit.",
  /** SA-959: the same over-cash refusal for a walk-in, who can't hold store credit: only another tender is left. */
  exceedsCashWalkIn:
    "Return recorded. That's more cash than was taken for this sale. Refund the rest by card or check.",
  /** SA-750r3: the refund is dated inside a closed day (409 COUNTER_SALE_DAY_CLOSED). The return is saved; nothing was paid out. */
  dayClosed:
    "Return recorded. This day is closed, so the refund can't be paid out now. Give store credit instead, or open the return and record the refund on a later date.",
  /** The same refusal for a walk-in, who can't hold store credit: only the later date is left. */
  dayClosedWalkIn:
    "Return recorded. This day is closed, so the refund can't be paid out now. Open the return and record the refund on a later date.",
  /** The server refuses the refund and the store credit for a source invoice that was voided or written off. */
  saleVoided:
    "Return recorded. Nothing was paid out, because an invoice for these goods was voided or written off. Keep this return if the goods are back and all from that sale. Otherwise open it, choose Undo this return, and record goods from another sale on that sale's order.",
  /** SA-727b: a saved REFUND-intent return with no refund yet (shown on the receipt; no amount paid). */
  pendingReceipt: "Return — refund pending, nothing paid out",
  /** The receipt after `saleVoided`: no refund is coming, so it never reads as pending. */
  voidedReceipt: "Return recorded, nothing to give back",
} as const;

/**
 * SA-972: what a WALK-IN reads for each refund refusal. Exhaustive (the compiler names a new kind), and no line names store
 * credit: a walk-in cannot hold it (SA-959), so the two kinds whose copy points there (a sale not fully paid, a sale paid with
 * store credit) read the one no-refund sentence, and the over-cash and closed-day lines have their own walk-in wording.
 */
const WALK_IN_NO_REFUND_LINE = `Return recorded. ${REFUND_COPY.walkInNoRefund}`;
export const WALK_IN_REFUND_LINE: Record<RefundErrorKind, string> = {
  changed: REFUND_COPY.changed,
  resolved: REFUND_COPY.resolved,
  resolvedAfterRetry: REFUND_COPY.resolvedAfterRetry,
  forbidden: REFUND_COPY.forbidden,
  readOnly: REFUND_COPY.readOnly,
  needsPaid: WALK_IN_NO_REFUND_LINE,
  refundedCash: REFUND_COPY.refundedCash,
  notRefundable: REFUND_COPY.notRefundable,
  paidWithCredit: WALK_IN_NO_REFUND_LINE,
  exceedsCash: REFUND_COPY.exceedsCashWalkIn,
  dayClosed: REFUND_COPY.dayClosedWalkIn,
  saleVoided: REFUND_COPY.saleVoided,
  failed: REFUND_COPY.failed,
};

export function refundErrorKind(err: unknown): RefundErrorKind {
  const res = (err as { response?: { status?: number; data?: { code?: string } } } | undefined)
    ?.response;
  if (res?.status === 403) return isReadOnlyRefusal(err) ? "readOnly" : "forbidden";
  if (res?.status === 409 && res.data?.code === API_ERROR_CODES.REFUND_AMOUNT_CHANGED)
    return "changed";
  if (res?.status === 409 && res.data?.code === API_ERROR_CODES.RETURN_ALREADY_RESOLVED)
    return "resolved";
  if (res?.status === 409 && res.data?.code === API_ERROR_CODES.REFUND_NEEDS_PAID_INVOICE)
    return "needsPaid";
  if (res?.status === 409 && res.data?.code === API_ERROR_CODES.RETURN_REFUNDED_CASH)
    return "refundedCash";
  if (res?.status === 409 && res.data?.code === API_ERROR_CODES.RETURN_NOT_REFUNDABLE)
    return "notRefundable";
  if (res?.status === 409 && res.data?.code === API_ERROR_CODES.REFUND_PAID_WITH_STORE_CREDIT)
    return "paidWithCredit";
  if (res?.status === 409 && res.data?.code === API_ERROR_CODES.REFUND_EXCEEDS_CASH_PAID)
    return "exceedsCash";
  if (res?.status === 409 && res.data?.code === API_ERROR_CODES.COUNTER_SALE_DAY_CLOSED)
    return "dayClosed";
  if (res?.status === 409 && res.data?.code === API_ERROR_CODES.RETURN_NOTHING_BILLED)
    return "saleVoided";
  return "failed";
}

/** SA-727: the quote's `paidMethods` are PaymentMethod values (sorted); the first one a refund can use preselects the
 *  "Refund by" tender (CREDIT_CARD -> CARD). Anything else (ACH, OTHER, none) falls back to Cash. */
export function tenderFromPaidMethods(
  methods: readonly string[] | undefined,
  noCash = false,
): InlineRefundTender {
  for (const m of methods ?? []) {
    if (m === "CASH" && !noCash) return "CASH";
    if (m === "CREDIT_CARD" || m === "CARD") return "CARD";
    if (m === "CHECK") return "CHECK";
  }
  return noCash ? "CARD" : "CASH";
}

/** W-3198: why Cash isn't in the list. */
export const noCashLine = (cashLeft: number, amount: string): string =>
  `This sale has ${fmt(cashLeft)} of its cash left, so the ${amount} can't go back in cash.`;

/** W-3198: what one press gave in cash and as store credit; `cash` 0 means none could be recorded. */
export const mixedRefundLine = (cash: number, total: number): string =>
  cash > 0
    ? `Refunded ${cashAndCredit(cash, total)}. Hand ${fmt(cash)} back to the customer.`
    : `No cash was recorded, so don't hand any over. ${storeCreditAddedLine(fmt(total))}`;

/** The hand-back sentence: card refunds go back on the card, cash/check are handed over. */
export function handBackLine(tender: InlineRefundTender, amount: string): string {
  return tender === "CARD"
    ? `Give ${amount} back on the customer's card at the terminal.`
    : `Hand ${amount} back to the customer.`;
}

/** Where a store-credit return's money lands, which decides how far the sentence can go:
 *  - "thisSale" / "chosenSale": the return window, opened on a sale or with its sale picked. The credit pays that sale first,
 *    and the page can't know what is open on it at the save (W-3430), so no figure is named.
 *  - "thisOrder": order create/edit, where the credit is held for the carrying order first.
 *  - "account": no sale named (the credit memo form). */
export type CreditContext = "thisSale" | "chosenSale" | "thisOrder" | "account";

/** W-712: what the money does, in the cashier's words (the quote-step note under the Total). */
export function creditOutcomeLine(
  amount: string,
  context: CreditContext,
  customerName?: string,
): string {
  const who = customerName?.trim() || "the customer";
  if (context === "thisSale" || context === "chosenSale")
    return `${amount} credit for ${who}. It first pays what is still open on ${context === "thisSale" ? "this sale" : "the sale you chose"} and no payment covers yet, and the rest stays as store credit.`;
  const base = `${amount} is given as store credit for ${who}`;
  if (context === "thisOrder") return `${base} and goes toward this order when you save.`;
  return `${base}.`;
}
export const NO_CREDIT_MEMO_SAVED = "Return saved. No credit memo.";
/** W-712: the confirm button names the action and the amount. */
export function takeBackCreditLabel(amount: string): string {
  return `Take back items and give ${amount} credit`;
}
export function takeBackRefundLabel(amount: string): string {
  return `Take back items and refund ${amount}`;
}

/** SA-929: after the submit, the words come from what the server recorded, not from what was chosen. */
export function refundedLine(tender: InlineRefundTender | undefined, amount: string): string {
  if (!tender) return `Refunded ${amount}.`;
  const how = tender === "CARD" ? "to the card" : tender === "CHECK" ? "by check" : "in cash";
  return `Refunded ${amount} ${how}.`;
}
export function storeCreditAddedLine(amount: string): string {
  return `${amount} given as store credit.`;
}
/** W-3184: the return's last screen, from the save's own answer; "store credit" is never a guess. */
export function returnCreditLine(
  amount: string,
  line?: { used: number; left: number; on: string[] },
): string {
  if (!line) return `${amount} credited.`;
  if (!(line.used > 0)) return storeCreditAddedLine(amount);
  const came = `${fmt(line.used)} came off ${line.on.join(", ") || "invoices"}.`;
  return line.left > 0 ? `${came} ${storeCreditAddedLine(fmt(line.left))}` : came;
}
/** The hand-over instruction that follows `refundedLine` (the amount is already stated there). */
export function handOverLine(tender: InlineRefundTender): string {
  return tender === "CARD"
    ? "Give it back on the customer's card at the terminal."
    : "Hand it back to the customer.";
}

export const TENDER_OPTIONS: { value: InlineRefundTender; label: string }[] = [
  { value: "CASH", label: "Cash" },
  { value: "CARD", label: "Card" },
  { value: "CHECK", label: "Check" },
];
