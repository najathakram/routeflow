import {
  API_ERROR_CODES,
  EXCESS_HOLD_SENTENCES,
  type ExcessHold,
  type InvoiceEditBlockReason,
} from "@routeflow/types";
import { creditLimitSentence } from "./credit-limit-copy";
import { creditedTotalCopy, ORDER_BELOW_CREDIT_UNCITED_COPY } from "./order-overpay";
import { CODED_COPY, codedToastCopy } from "./generic-toast-copy";
import { PRICE_RIGHTS_COPY } from "./price-rights-copy";
import {
  TAKE_BACK_WRITE_OFF_FIRST,
  WRITTEN_OFF_LOCKED_DEFAULT_COPY,
} from "@routeflow/types/payment-refusal-copy";

/** W-2579: a credited line only goes up; taking more back starts from the invoice. */
const UP_ONLY = "so it can go up, not down. To take more back, give a credit memo.";

/**
 * IF-2.13: the words for every reason an issued invoice can't be edited. The server sends a `reason`, never the words
 * the screen shows (its `message` is for logs and other clients); a new reason breaks the build here until it has copy.
 */
export const INVOICE_EDIT_REFUSAL_COPY: Record<InvoiceEditBlockReason, string> = {
  ORDER_LINKED: "This invoice comes from an order. Change the order and the invoice updates.",
  PART_OF_ORDER:
    "This invoice covers only part of its order. Void it and make a new one, or add a credit memo.",
  ORDER_REOPENED_AFTER_PAYMENT:
    "This order was reopened after it was paid. Deliver it again, or give credit.",
  NOT_ADMIN:
    "Your account can't change a sent invoice. Ask an admin to change it, or to give you access.",
  PENDING_PAYMENT: "A payment is waiting to be confirmed. Confirm or remove it first, then edit.",
  PAID: "This invoice has a payment, so it can't be changed yet. Add a credit memo instead.",
  CREDIT: `A credit memo or return covers part of this invoice, ${UP_ONLY}`,
  VOID: "This invoice is void. Restore it first, then edit it.",
  WRITTEN_OFF: WRITTEN_OFF_LOCKED_DEFAULT_COPY,
  FILED: "This invoice is in a tax month that was already filed.",
  ISSUE_DATE: "The invoice date can't change on an issued invoice.",
  DEPOSIT:
    "The deposit terms stay as issued. Add a credit memo or a new invoice to change what is owed.",
  ZERO_TOTAL: "An issued invoice can't go to zero. Void it or add a credit memo.",
  UNIT_LINE: "An issued invoice with a line sold by a unit can't change its lines yet.",
  TOTAL_NOT_FROM_LINES: "This invoice's total is not what its lines add up to.",
};

/**
 * W-1722: the server's CREDIT reason means two things. A save refused for one credited line says the per-line sentence
 * above; a screen that says the whole invoice can't be edited (the edit page's lock screen, the toast after a memo, the
 * saved page's disabled Edit) says this one.
 */
export const INVOICE_LOCKED_BY_CREDIT =
  "A credit memo or return covers this invoice, so it can't be changed.";

/** A void invoice whose order is cancelled can't be unvoided (W-2857), so the way on is a new one. */
export const VOID_ORDER_CANCELLED_COPY =
  "This invoice is void and its order is cancelled. Make a new invoice instead.";

/** The sentence for a whole-invoice lock: CREDIT gets the whole-invoice wording, every other reason its fixed copy. */
export function invoiceLockedCopy(
  reason: string | null | undefined,
  orderStatus?: string | null,
): string {
  if (reason === "VOID" && orderStatus === "CANCELLED") return VOID_ORDER_CANCELLED_COPY;
  return reason === "CREDIT" ? INVOICE_LOCKED_BY_CREDIT : invoiceEditRefusalCopy(reason);
}

/** The copy for a reason the server sent; an unknown future reason gets a safe sentence, never the server's message. */
export function invoiceEditRefusalCopy(
  reason: string | null | undefined,
  body?: { creditedTotal?: unknown; draft?: unknown },
): string {
  // W-2635: a refusal that carries its own figure, or is on a draft, has its own sentence
  if (body?.creditedTotal !== undefined || body?.draft === true) {
    const data = { ...body, code: API_ERROR_CODES.INVOICE_EDIT_REFUSED, reason };
    const own = codedToastCopy({ response: { status: 409, data } });
    if (own) return own;
  }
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
  if (status === "WRITTEN_OFF")
    return `This invoice was written off, so it can't be voided. ${TAKE_BACK_WRITE_OFF_FIRST}`;
  return null;
}

/**
 * W-1761: the sentence under the disabled Edit item, from the server's reason alone plus the invoice status. A paid
 * invoice can't be voided, so the part-of-order advice drops "void it" and names Give credit.
 */
export function invoiceEditHint(
  reason: string | null | undefined,
  status: string,
  orderStatus?: string | null,
): string {
  if (reason === "PART_OF_ORDER" && status === "PAID")
    return "This invoice covers only part of its order. Give credit instead.";
  return invoiceLockedCopy(reason, orderStatus);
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

/** W-2582: the review's way on: give a credit memo, open the invoice or the customer, or go back to editing. */
export type ReviewDoor = "memo" | "invoice" | "customer" | "back";
export interface ReviewRefusal {
  sentence: string;
  door: ReviewDoor;
  /** The sentence names the line and its memo already, so earlier memos don't reword it. */
  named?: boolean;
}

const LAST_LINE_PAID = "This is the invoice's last line. Give a credit memo instead.";

/** One entry per hold: a new `ExcessHold` breaks the build here. Where it says nothing of its own, the shared sentence. */
export const HOLD_REFUSALS: Record<ExcessHold, ReviewRefusal> = {
  CREDIT_ON_ORDER: {
    sentence: "This sale already has credit on it.",
    door: "memo",
  },
  WALK_IN: {
    sentence:
      "On the invoice, open View receipt and void the payment. Record what you kept, then make this change. If that day's till is closed, the payment can't be voided.",
    door: "invoice",
  },
  PAYMENT_ON_RUN_OR_TILL: {
    sentence: `This money is on a till or a driver's run, so it can't become credit here. Give a credit memo instead.`,
    door: "memo",
  },
  UNCONFIRMED: { sentence: EXCESS_HOLD_SENTENCES.UNCONFIRMED, door: "invoice" },
};

/** Every other block reason's way on is the invoice itself. */
const BLOCK_DOORS: Partial<Record<InvoiceEditBlockReason, ReviewDoor>> = {
  PAID: "memo",
  CREDIT: "memo",
  ISSUE_DATE: "back",
  DEPOSIT: "back",
  UNIT_LINE: "back",
  TOTAL_NOT_FROM_LINES: "back",
};

const CHANGED =
  "This invoice changed while you were working. Go back to editing and review it again.";

/** The toast's own sentence for a code, so the two can't drift; the way on is the editor. */
const coded = (code: string): ReviewRefusal => ({ sentence: CODED_COPY[code], door: "back" });

/** The codes the sale edit's own judge answers with, beside `INVOICE_EDIT_REFUSED` and a hold. */
export const CODE_REFUSALS: Record<string, ReviewRefusal> = {
  [API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT]: {
    sentence: `A credit memo or return already covers this line, ${UP_ONLY}`,
    door: "memo",
  },
  [API_ERROR_CODES.ORDER_BELOW_RETURN_CREDIT]: {
    sentence: "A return already covers this line. It can go up, not down.",
    door: "back",
  },
  [API_ERROR_CODES.ORDER_DELIVERY_QUANTITIES_MISSING]: {
    sentence: `This line has no delivered quantity on record. Give a credit memo instead.`,
    door: "memo",
  },
  [API_ERROR_CODES.LINE_ALREADY_DELIVERED]: {
    sentence: `These goods were already delivered, so this line can't be changed here. Give a credit memo instead.`,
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
    sentence: INVOICE_EDIT_REFUSAL_COPY.WRITTEN_OFF,
    door: "invoice",
  },
  [API_ERROR_CODES.FILED_PERIOD_LOCKED]: {
    sentence: INVOICE_EDIT_REFUSAL_COPY.FILED,
    door: "invoice",
  },
  [API_ERROR_CODES.PRICE_EDIT_NOT_PERMITTED]: { sentence: PRICE_RIGHTS_COPY, door: "back" },
  [API_ERROR_CODES.INSUFFICIENT_STOCK]: {
    sentence: "There isn't enough stock for this change. Lower the quantity and review it again.",
    door: "back",
  },
  [API_ERROR_CODES.UNIT_AWARE_LINE]: {
    sentence:
      "A line sold by a unit takes a whole number of that unit. Change it and review again.",
    door: "back",
  },
  [API_ERROR_CODES.UNIT_NOT_OFFERED]: coded(API_ERROR_CODES.UNIT_NOT_OFFERED),
  [API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT]: { sentence: CHANGED, door: "back" },
  [API_ERROR_CODES.CONCURRENT_UPDATE]: { sentence: CHANGED, door: "back" },
  [API_ERROR_CODES.INVOICE_CHANGED_CONCURRENTLY]: { sentence: CHANGED, door: "back" },
  [API_ERROR_CODES.STOCK_COUNT_COMMITTING]: coded(API_ERROR_CODES.STOCK_COUNT_COMMITTING),
  [API_ERROR_CODES.STOCK_COUNT_SEEDING]: coded(API_ERROR_CODES.STOCK_COUNT_SEEDING),
};

/**
 * W-2582: the review's sentence and way on for anything the server refuses with. `code` is the answer's `wouldRefuse` (a
 * code, or on the plain path an `InvoiceEditBlockReason`); the server's message is never read.
 */
export function reviewRefusal(
  code: string,
  extra: {
    reason?: string;
    /** W-3151, `UNIT_TO_PIECES`: the pieces the customer has, and the pieces this edit bills. */
    delivered?: number;
    billed?: number;
    lineId?: string;
    /** The lines the shelf question is asked about. */
    cuts?: readonly { orderItemId: string }[];
    heldBy?: ExcessHold;
    paid?: number;
    limit?: number;
    exposure?: number;
    /** A walk-in can't hold credit: the server refuses every memo, so none is offered. */
    walkIn?: boolean;
    /** `ORDER_EDIT_BELOW_CREDIT`'s own fields; `creditNoteId` is null with no memo line: a return, or a products memo. */
    by?: string;
    productName?: string;
    creditNoteId?: string | null;
    /** W-2635: a memo tied to no line refused it. */
    uncited?: boolean;
    /** W-2635: the total would fall below this much already credited. */
    creditedTotal?: number;
    /** The server's figure for the whole invoice. */
    creditedBefore?: number;
  } = {},
): ReviewRefusal {
  const out = refusalFor(code, extra);
  if (!extra.walkIn || out.door !== "memo") return out;
  // Voiding the payment frees only a hold the money makes; any other refusal is still there afterwards.
  const block = code === API_ERROR_CODES.INVOICE_EDIT_REFUSED ? extra.reason : code;
  const voidFirst =
    block === "PAID" ||
    code === API_ERROR_CODES.ORDER_EDIT_EMPTIES_INVOICE ||
    (code === API_ERROR_CODES.ORDER_EDIT_WOULD_OVERPAY && extra.heldBy !== "CREDIT_ON_ORDER");
  if (voidFirst) return HOLD_REFUSALS.WALK_IN;
  return {
    sentence: out.sentence.replace(/ (Give a credit memo|To take more back).*$/, ""),
    door: "invoice",
  };
}

function refusalFor(
  code: string,
  extra: NonNullable<Parameters<typeof reviewRefusal>[1]>,
): ReviewRefusal {
  // W-3151: fewer single pieces than the unit held, with the goods still out.
  if (extra.reason === "UNIT_TO_PIECES")
    return {
      sentence: extra.delivered
        ? `The customer has ${extra.delivered} pieces and this bills ${extra.billed}. ${
            extra.cuts?.some((c) => c.orderItemId === extra.lineId)
              ? `Choose "Back on the shelf", bill all ${extra.delivered}, or keep the unit.`
              : `Bill all ${extra.delivered}, or keep the unit.`
          }`
        : 'The customer has more pieces than this bills. Choose "Back on the shelf". Or bill them all, or keep the unit.',
      door: "back",
    };
  if (code === API_ERROR_CODES.ORDER_EDIT_WOULD_OVERPAY)
    return extra.heldBy
      ? HOLD_REFUSALS[extra.heldBy]
      : {
          sentence:
            "This would take the invoice below what was already paid. Add a credit memo for the difference instead.",
          door: "memo",
        };
  if (
    code === API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED ||
    code === API_ERROR_CODES.CREDIT_LIMIT_REFUSED
  )
    return { sentence: creditLimitSentence(extra.limit, extra.exposure), door: "customer" };
  if (code === API_ERROR_CODES.ORDER_EDIT_EMPTIES_INVOICE)
    return (extra.paid ?? 0) > 0
      ? { sentence: LAST_LINE_PAID, door: "memo" }
      : {
          sentence:
            "Taking off the last line would leave nothing on the invoice. Void the sale instead.",
          door: "invoice",
        };
  if (code === API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT && extra.uncited)
    return { sentence: ORDER_BELOW_CREDIT_UNCITED_COPY, door: "invoice" };
  if (code === API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT && extra.by === "lowered") {
    if (extra.creditNoteId && extra.productName)
      return {
        sentence: `${extra.productName} already has a credit memo, so it can go up, not down. To take more back, give another credit memo.`,
        door: "memo",
        named: true,
      };
    // No memo line names it: a return, or a memo by product. The figure is the whole invoice's, so no line is claimed.
    return { ...CODE_REFUSALS[code], door: (extra.creditedBefore ?? 0) > 0 ? "memo" : "invoice" };
  }
  if (code === API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT && extra.creditedTotal !== undefined)
    return { sentence: creditedTotalCopy(extra.creditedTotal), door: "invoice", named: true };
  // The same floor without its figure: a ready-made access isn't served it (W-3599).
  if (code === API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT && extra.uncited === false && !extra.by)
    return {
      sentence: "This invoice can't go below what was already credited on it.",
      door: "invoice",
    };
  const block = code === API_ERROR_CODES.INVOICE_EDIT_REFUSED ? extra.reason : code;
  if (block && block in INVOICE_EDIT_REFUSAL_COPY)
    return {
      sentence: invoiceEditRefusalCopy(block, extra),
      door: BLOCK_DOORS[block as InvoiceEditBlockReason] ?? "invoice",
    };
  return (
    CODE_REFUSALS[code] ?? {
      sentence: "We couldn't make this change. Open the invoice, or go back and change less.",
      door: "invoice",
    }
  );
}
