import {
  API_ERROR_CODES,
  EXCESS_HOLD_SENTENCES,
  type ExcessHold,
  type InvoiceEditBlockReason,
} from "@routeflow/types";
import { CREDIT_REFUSED_EDIT_COPY, creditLimitSentence } from "./credit-limit-copy";

/**
 * IF-2.13: the words for every reason an issued invoice can't be edited. The server sends a `reason`, never the words
 * the screen shows (its `message` is for logs and other clients); a new reason breaks the build here until it has copy.
 */
export const INVOICE_EDIT_REFUSAL_COPY: Record<InvoiceEditBlockReason, string> = {
  ORDER_LINKED: "This invoice comes from an order. Change the order and the invoice updates.",
  PART_OF_ORDER:
    "This invoice covers only part of its order. Void it and make a new one, or add a credit note.",
  ORDER_REOPENED_AFTER_PAYMENT:
    "This order was reopened after it was paid. Deliver it again, or give credit.",
  NOT_ADMIN: "Only an admin can change an invoice that was already sent.",
  PAYING_CASH: "A cash payment is waiting for approval. Approve or reject it, then you can edit.",
  PAYING_ONLINE:
    "The customer has an online payment open. You can edit once they pay, it's cancelled, or it expires.",
  PENDING_PAYMENT: "A payment is waiting to be confirmed. Confirm or remove it first, then edit.",
  PAID: "This invoice has a payment, so it can't be changed yet. Add a credit note instead.",
  CREDIT: "A credit memo or return covers part of this invoice, so that part can't change.",
  VOID: "This invoice is void. Restore it first, then edit it.",
  WRITTEN_OFF: "This invoice was written off, so it can't be changed.",
  FILED: "This invoice is in a tax month that was already filed.",
  ISSUE_DATE: "The invoice date can't change on a sent invoice.",
  DEPOSIT:
    "The deposit terms stay as sent. Add a credit note or a new invoice to change what is owed.",
  ZERO_TOTAL: "A sent invoice can't go to zero. Void it or add a credit note.",
  UNIT_LINE: "A sent invoice with a line sold by a unit can't change its lines yet.",
  TOTAL_NOT_FROM_LINES: "This invoice's total is not what its lines add up to.",
};

/**
 * W-1722: the server's CREDIT reason means two things. A save refused for one credited line says the per-line sentence
 * above; a screen that says the whole invoice can't be edited (the edit page's lock screen, the toast after a memo, the
 * saved page's disabled Edit) says this one.
 */
export const INVOICE_LOCKED_BY_CREDIT =
  "A credit memo or return covers this invoice, so it can't be changed.";

/** The sentence for a whole-invoice lock: CREDIT gets the whole-invoice wording, every other reason its fixed copy. */
export function invoiceLockedCopy(reason: string | null | undefined): string {
  return reason === "CREDIT" ? INVOICE_LOCKED_BY_CREDIT : invoiceEditRefusalCopy(reason);
}

/** The copy for a reason the server sent; an unknown future reason gets a safe sentence, never the server's message. */
export function invoiceEditRefusalCopy(reason: string | null | undefined): string {
  return (
    INVOICE_EDIT_REFUSAL_COPY[reason as InvoiceEditBlockReason] ??
    "This invoice can't be changed right now."
  );
}

/** W-1761: why Void is off (null while it is on), with the path that works. */
export function voidDisabledReason(status: string): string | null {
  if (status === "PAID")
    return "A paid invoice can't be voided. Give credit, or remove the payment first.";
  if (status === "VOID") return "This invoice is already void.";
  if (status === "WRITTEN_OFF") return "This invoice was written off, so it can't be voided.";
  return null;
}

/**
 * W-1761: the sentence under the disabled Edit item, from the server's reason alone plus the invoice status. A paid
 * invoice can't be voided, so the part-of-order advice drops "void it" and names Give credit.
 */
export function invoiceEditHint(reason: string | null | undefined, status: string): string {
  if (reason === "PART_OF_ORDER" && status === "PAID")
    return "This invoice covers only part of its order. Give credit instead.";
  return invoiceLockedCopy(reason);
}

/** W-1761: the visible line under a disabled Void item (so it reads on touch too); undefined while Void is on. */
export function voidMenuHint(
  canVoid: boolean,
  status: string,
  readOnlyGate: { readOnly: boolean; line?: string | null },
): string | undefined {
  if (!canVoid) return voidDisabledReason(status) ?? undefined;
  if (readOnlyGate.readOnly) return readOnlyGate.line ?? "This workspace is read-only.";
  return undefined;
}

/**
 * W-1757: the sentence for a refusal the save gave or would give: the credit limit from its own numbers, every other
 * reason from the fixed copy. Never the server's message.
 */
export function invoiceRefusalSentence(
  reason: string | null | undefined,
  refusal?: { limit?: number; exposure?: number } | null,
): string {
  return reason === API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED
    ? creditLimitSentence(refusal?.limit, refusal?.exposure)
    : invoiceEditRefusalCopy(reason);
}

/** W-2582: the review's way on: give a credit memo, open the invoice or the customer, or go back to editing. */
export type ReviewDoor = "memo" | "invoice" | "customer" | "back";
export interface ReviewRefusal {
  sentence: string;
  door: ReviewDoor;
}

const PROFIT = "Profit will still count the cost of these goods.";
const MONEY_WEEK_ONE = `This is more than one payment can cover. Give a credit memo instead. ${PROFIT}`;

/** One entry per hold: a new `ExcessHold` breaks the build here. Where it says nothing of its own, the shared sentence. */
export const HOLD_REFUSALS: Record<ExcessHold, ReviewRefusal> = {
  ALREADY_OVERPAID: { sentence: EXCESS_HOLD_SENTENCES.ALREADY_OVERPAID, door: "memo" },
  CREDIT_ON_ORDER: {
    sentence: `A credit memo or return already covers part of this sale. Give a credit memo for the difference instead. ${PROFIT}`,
    door: "memo",
  },
  WALK_IN: {
    sentence:
      "Walk-in customers can't hold credit. On the invoice, void the payment and record what you kept, then make this change.",
    door: "invoice",
  },
  PAYMENT_ON_RUN_OR_TILL: {
    sentence: `This money is on a till or a driver's run, so it can't become credit here. Give a credit memo instead. ${PROFIT}`,
    door: "memo",
  },
  UNCONFIRMED: { sentence: EXCESS_HOLD_SENTENCES.UNCONFIRMED, door: "invoice" },
  WHOLE_PAYMENT: { sentence: MONEY_WEEK_ONE, door: "memo" },
};

const BLOCK_DOORS: Record<InvoiceEditBlockReason, ReviewDoor> = {
  ORDER_LINKED: "invoice",
  PART_OF_ORDER: "invoice",
  ORDER_REOPENED_AFTER_PAYMENT: "invoice",
  NOT_ADMIN: "invoice",
  PAYING_CASH: "invoice",
  PAYING_ONLINE: "invoice",
  PENDING_PAYMENT: "invoice",
  PAID: "memo",
  CREDIT: "invoice",
  VOID: "invoice",
  WRITTEN_OFF: "invoice",
  FILED: "invoice",
  ISSUE_DATE: "back",
  DEPOSIT: "back",
  ZERO_TOTAL: "invoice",
  UNIT_LINE: "back",
  TOTAL_NOT_FROM_LINES: "back",
};

const CHANGED =
  "This invoice changed while you were working. Go back to editing and review it again.";
const COUNTING = "A stock count is being saved. Go back to editing and try again in a minute.";

/** The codes the sale edit's own judge answers with, beside `INVOICE_EDIT_REFUSED` and a hold. */
export const CODE_REFUSALS: Record<string, ReviewRefusal> = {
  [API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT]: {
    sentence: "A credit memo already covers this line. It can go up, not down.",
    door: "back",
  },
  [API_ERROR_CODES.ORDER_BELOW_RETURN_CREDIT]: {
    sentence: "A return already covers this line. It can go up, not down.",
    door: "back",
  },
  [API_ERROR_CODES.ORDER_DELIVERY_QUANTITIES_MISSING]: {
    sentence: `This line has no delivered quantity on record. Set what was delivered before changing it, or give a credit memo. ${PROFIT}`,
    door: "memo",
  },
  [API_ERROR_CODES.LINE_ALREADY_DELIVERED]: {
    sentence: `These goods were already delivered, so this line can't be changed here. Give a credit memo instead. ${PROFIT}`,
    door: "memo",
  },
  [API_ERROR_CODES.ORDER_EDIT_DELIVERED_LINES]: {
    sentence: `These goods were already delivered, so this line can't be changed here. Give a credit memo instead. ${PROFIT}`,
    door: "memo",
  },
  [API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW]: {
    sentence:
      "This sale's invoices need a look before it can change. Open the invoice to check them.",
    door: "invoice",
  },
  [API_ERROR_CODES.INVOICE_SALE_HAS_SIBLINGS]: {
    sentence: "This sale is billed on more than one invoice, so it can't be changed from this one.",
    door: "invoice",
  },
  [API_ERROR_CODES.INVOICE_ALREADY_WRITTEN_OFF]: {
    sentence: "An invoice for this sale was written off, so the sale can't change.",
    door: "invoice",
  },
  [API_ERROR_CODES.FILED_PERIOD_LOCKED]: {
    sentence: "This invoice is in a tax month that was already filed.",
    door: "invoice",
  },
  [API_ERROR_CODES.INSUFFICIENT_STOCK]: {
    sentence: "There isn't enough stock for this change. Lower the quantity and review it again.",
    door: "back",
  },
  [API_ERROR_CODES.UNIT_AWARE_LINE]: {
    sentence:
      "A line sold by a unit takes a whole number of that unit. Change it and review again.",
    door: "back",
  },
  [API_ERROR_CODES.UNIT_NOT_OFFERED]: {
    sentence: "That unit is no longer sold for this product. Take the line's change back.",
    door: "back",
  },
  [API_ERROR_CODES.CREDIT_LIMIT_REFUSED]: { sentence: CREDIT_REFUSED_EDIT_COPY, door: "back" },
  [API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT]: { sentence: CHANGED, door: "back" },
  [API_ERROR_CODES.CONCURRENT_UPDATE]: { sentence: CHANGED, door: "back" },
  [API_ERROR_CODES.INVOICE_CHANGED_CONCURRENTLY]: { sentence: CHANGED, door: "back" },
  [API_ERROR_CODES.STOCK_COUNT_COMMITTING]: { sentence: COUNTING, door: "back" },
  [API_ERROR_CODES.STOCK_COUNT_SEEDING]: { sentence: COUNTING, door: "back" },
};

/**
 * W-2582: the review's sentence and way on for anything the server refuses with. `code` is the answer's `wouldRefuse` (a
 * code, or on the plain path an `InvoiceEditBlockReason`); the server's message is never read.
 */
export function reviewRefusal(
  code: string,
  extra: {
    reason?: string;
    heldBy?: ExcessHold;
    paid?: number;
    limit?: number;
    exposure?: number;
  } = {},
): ReviewRefusal {
  if (code === API_ERROR_CODES.ORDER_EDIT_WOULD_OVERPAY)
    return extra.heldBy
      ? HOLD_REFUSALS[extra.heldBy]
      : {
          sentence:
            "This would take the invoice below what was already paid. Add a credit memo for the difference instead.",
          door: "memo",
        };
  if (code === API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED)
    return { sentence: creditLimitSentence(extra.limit, extra.exposure), door: "customer" };
  if (code === API_ERROR_CODES.ORDER_EDIT_EMPTIES_INVOICE)
    return (extra.paid ?? 0) > 0
      ? { sentence: MONEY_WEEK_ONE, door: "memo" }
      : {
          sentence:
            "Taking off the last line would leave nothing on the invoice. Void the sale instead.",
          door: "invoice",
        };
  const block = code === API_ERROR_CODES.INVOICE_EDIT_REFUSED ? extra.reason : code;
  if (block && block in BLOCK_DOORS)
    return {
      sentence: invoiceEditRefusalCopy(block),
      door: BLOCK_DOORS[block as InvoiceEditBlockReason],
    };
  return (
    CODE_REFUSALS[code] ?? {
      sentence: "We couldn't make this change. Open the invoice, or go back and change less.",
      door: "invoice",
    }
  );
}
