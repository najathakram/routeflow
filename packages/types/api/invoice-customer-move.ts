// W-1850 PR-1: moving a DRAFT, order-less invoice to another customer (POST /invoices/:id/change-customer). The request
// type, the refusal codes and their one-sentence copy live here so web now, and mobile later, read the same words and the
// same table; the API pins its own union to `INVOICE_CUSTOMER_MOVE_REFUSAL_VALUES` (invoice-customer-move.parity.spec.ts).

/** The body of POST /invoices/:id/change-customer. `expectedUpdatedAt` is the invoice token the editor holds (required). */
export interface ChangeInvoiceCustomerRequest {
  /** The customer to bill instead. */
  customerId: string;
  /** The invoice's `updatedAt` as the screen last read it; a different one is a 409 STALE and nothing is written. */
  expectedUpdatedAt: string;
  /** Optional, at most `MAX_INVOICE_CUSTOMER_MOVE_REASON` characters; stored on the audit row. */
  reason?: string;
  /** After a 409 RESTRICTION_WARNING for the new customer: the same acknowledgement every staff write resends. */
  restrictionOverrides?: Array<{ lineKey: string; reason: string }>;
  warningHash?: string;
  /** W-1913: a PAID invoice moves only when an admin answers who paid; only NEW_CUSTOMER moves it. No default. */
  paidBy?: InvoiceCustomerMovePaidBy;
  /** W-1913 PR-B: the `customerMoveId` of the move being undone, when it is the latest one. */
  undoOf?: string;
  /** W-3910: the order's other live invoices as the person saw them; they move too. Another set or state now: 409. */
  siblings?: Array<{ invoiceId: string; expectedUpdatedAt: string }>;
}

export const INVOICE_CUSTOMER_MOVE_PAID_BY_VALUES = [
  "NEW_CUSTOMER",
  "OLD_CUSTOMER",
  "NOT_SURE",
] as const;
export type InvoiceCustomerMovePaidBy = (typeof INVOICE_CUSTOMER_MOVE_PAID_BY_VALUES)[number];

export const MAX_INVOICE_CUSTOMER_MOVE_REASON = 500;

/**
 * Why a move is refused, in the order the server judges them (first hit wins, one code each). The 409/400 body is
 * `{ code: "INVOICE_CUSTOMER_MOVE_REFUSED", reason, message, nextStep }`; `reason` is one of these.
 */
export const INVOICE_CUSTOMER_MOVE_REFUSAL_VALUES = [
  "STALE",
  "NOT_DRAFT",
  "WHO_PAID",
  "CARD_OR_ONLINE",
  "EXCESS_KEPT",
  "PAID_MONEY_LINKED",
  "ORDER_LINKED",
  "DELIVERY_BATCH",
  "PAYMENT_RECORDED",
  "PAYMENT_GROUP",
  "CREDIT_MEMO_LINKED",
  "OPEN_PAY_REQUEST",
  "LINKED_DOCUMENT",
  "COMMISSION_CLAIMED",
  "TARGET_INVALID",
  "TARGET_INACTIVE",
  "TOTALS_WOULD_CHANGE",
  "FILED_PERIOD",
] as const;
export type InvoiceCustomerMoveRefusal = (typeof INVOICE_CUSTOMER_MOVE_REFUSAL_VALUES)[number];

/** The step a refusal offers as a button, when one exists today. OPEN_INVOICE is the order page's: it never links to itself. */
export type InvoiceCustomerMoveNextStep =
  "REVERT_TO_DRAFT" | "OPEN_ORDER" | "OPEN_INVOICE" | "VOID_INVOICE" | "CREDIT_MEMO";

/**
 * W-1909 PR-2: the rule of the order that refused, sent as `detail` on an ORDER_LINKED body, first failing rule in the
 * server's order (`orderRefusalDetail`, invoice-customer-move.ts; pinned by invoice-customer-move.order-admission.spec.ts).
 */
export const INVOICE_CUSTOMER_MOVE_ORDER_DETAIL_VALUES = [
  "ORDER_STATUS",
  "OTHER_INVOICE",
  "ROUTE",
  "STOP_SHARED",
  "DELIVERY_BATCH",
  "COUNTER_SALE",
  "RETURN",
  "CREDIT_NOTE",
  "TRANSACTION",
  "OPEN_REVIEW",
  "TEMPLATE",
  "BUYER_PORTAL",
  "TAX_EXEMPTION",
] as const;
export type InvoiceCustomerMoveOrderDetail =
  (typeof INVOICE_CUSTOMER_MOVE_ORDER_DETAIL_VALUES)[number];

/** One sentence per refusal, with the step to take. The server sends the same `message`; the client picks the button from `nextStep`. */
export const INVOICE_CUSTOMER_MOVE_COPY: Readonly<
  Record<
    InvoiceCustomerMoveRefusal,
    { message: string; nextStep: InvoiceCustomerMoveNextStep | null }
  >
> = {
  STALE: {
    message: "Someone changed this invoice since you opened it. Reload it and try again.",
    nextStep: null,
  },
  NOT_DRAFT: {
    message: "Only a draft invoice can change customer. Return it to draft first.",
    nextStep: "REVERT_TO_DRAFT",
  },
  WHO_PAID: {
    message:
      "This invoice stays with the old customer unless the new customer paid it. To bill the new customer instead, give the old customer a credit memo, then create a new invoice.",
    nextStep: "CREDIT_MEMO",
  },
  CARD_OR_ONLINE: {
    message: "This invoice was paid by card or online, so it stays with the old customer.",
    nextStep: null,
  },
  EXCESS_KEPT: {
    message:
      "Part of this payment was kept as credit for the old customer, so the invoice stays with the old customer.",
    nextStep: null,
  },
  PAID_MONEY_LINKED: {
    message:
      "A credit, refund, bounced check, bounce fee or write-off is recorded on this invoice, so it stays with the old customer.",
    nextStep: null,
  },
  ORDER_LINKED: {
    message:
      "This invoice belongs to an order. Cancel the order or void the invoice, then bill the right customer.",
    nextStep: "OPEN_ORDER",
  },
  DELIVERY_BATCH: {
    message:
      "This invoice is part of a delivery. Void it and create a new one for the right customer.",
    nextStep: "VOID_INVOICE",
  },
  PAYMENT_RECORDED: {
    message:
      "A payment or credit is recorded on this invoice. Void it and create a new one for the right customer.",
    nextStep: "VOID_INVOICE",
  },
  PAYMENT_GROUP: {
    message:
      "A payment on this invoice also paid another invoice, so its customer can't change. Create a new invoice for the right customer.",
    nextStep: null,
  },
  CREDIT_MEMO_LINKED: {
    message:
      "A credit memo is linked to this invoice. Void it and create a new one for the right customer.",
    nextStep: "VOID_INVOICE",
  },
  OPEN_PAY_REQUEST: {
    message:
      "A payment request is open for this customer. Let it finish or cancel it, then try again.",
    nextStep: null,
  },
  LINKED_DOCUMENT: {
    message:
      "This invoice is linked to another document. Void it and create a new one for the right customer.",
    nextStep: "VOID_INVOICE",
  },
  COMMISSION_CLAIMED: {
    message:
      "A sales commission on this invoice was already claimed. Void it and create a new one for the right customer.",
    nextStep: "VOID_INVOICE",
  },
  TARGET_INVALID: {
    message: "This customer can't be billed. Pick a different customer.",
    nextStep: null,
  },
  TARGET_INACTIVE: {
    message: "This customer is inactive. Pick an active customer.",
    nextStep: null,
  },
  TOTALS_WOULD_CHANGE: {
    message:
      "Moving this invoice would change what it bills (tax or currency). Void it and create a new one for this customer.",
    nextStep: "VOID_INVOICE",
  },
  FILED_PERIOD: {
    message:
      "This invoice has regulated sales in a filed period. Void it and record a new invoice for the right customer.",
    nextStep: "VOID_INVOICE",
  },
};

/** TARGET_INACTIVE with the customer's name (W-1909): the picker only offers active customers, so this is the race or a stale link. */
export function invoiceCustomerMoveInactiveMessage(name: string): string {
  return `${name} is inactive. Pick an active customer.`;
}

/**
 * W-1909: a VOID invoice in a filed tax month. The usual FILED_PERIOD sentence sends the user to void the invoice; a void
 * one is already void, so it points at the one step that is left.
 */
export const INVOICE_CUSTOMER_MOVE_VOID_FILED_PERIOD_COPY: {
  message: string;
  nextStep: InvoiceCustomerMoveNextStep | null;
} = {
  message:
    "This invoice's tax month is already filed, so its customer can't change. Create a new invoice for the right customer.",
  nextStep: null,
};

/** The notice the dialog shows beside the picked customer (owner Q1: the old customer's prices, terms and notes stay). */
export function invoiceCustomerMoveNotice(oldCustomerName: string): string {
  return `Prices, terms and notes were set for ${oldCustomerName}. Check them before you send.`;
}

/** Shown on a sent invoice in place of the picker (owner Q2: two steps for staff who are not admins). */
export const invoiceCustomerMoveSentNotice = (oldName: string): string =>
  `This invoice was issued to ${oldName}. Return it to draft to change the customer.`;

/**
 * W-1909 PR-2 (the W-1913 panel's dead end): voidInvoice refuses an invoice with cash, check or card money on it, so a
 * refusal of such an invoice never says "void it" or offers the Void button. The API sends `externalPayment: true` with it.
 */
export const INVOICE_CUSTOMER_MOVE_EXTERNAL_PAYMENT_COPY: {
  message: string;
  nextStep: InvoiceCustomerMoveNextStep | null;
} = {
  message:
    "A payment is recorded on this invoice. To move it, first use Void payment on it, then void the invoice and create a new one for the right customer.",
  nextStep: null,
};

/**
 * A SENT, VIEWED or OVERDUE invoice with a payment row cannot go back to draft (the server refuses it), so the step before
 * a move is the payment, not Revert to draft. A cleared payment is reversed or refunded; one that has not cleared yet
 * (a post-dated check, an unconfirmed payment) is cleared or removed.
 */
export const INVOICE_CUSTOMER_MOVE_SENT_PAYMENT_COPY: {
  message: string;
  nextStep: InvoiceCustomerMoveNextStep | null;
} = {
  message:
    "A payment is recorded on this invoice. To move it, first use Void payment on it, then try again.",
  nextStep: null,
};
/** An order-linked PAID invoice: the move after the reopen is still judged by the order's rules. */
export const INVOICE_CUSTOMER_MOVE_PAID_REOPEN_ORDER_COPY: {
  message: string;
  nextStep: InvoiceCustomerMoveNextStep | null;
} = {
  message:
    "A payment is recorded on this paid invoice. To move it, reopen the invoice and use Void payment on the payment, then choose Change again. If this invoice's order doesn't allow the move, you'll be told what to do next.",
  nextStep: null,
};
/** A paid walk-in (counter) sale: reopen is always refused for it, so no step is named. */
export const INVOICE_CUSTOMER_MOVE_COUNTER_SALE_COPY: {
  message: string;
  nextStep: InvoiceCustomerMoveNextStep | null;
} = {
  message: "This is a paid counter sale, so it can't change customer yet.",
  nextStep: null,
};
/** A PAID invoice hides Void payment, so the working path starts with Reopen invoice (it keeps the payments, as a draft). */
export const INVOICE_CUSTOMER_MOVE_PAID_REOPEN_COPY: {
  message: string;
  nextStep: InvoiceCustomerMoveNextStep | null;
} = {
  message:
    "A payment is recorded on this paid invoice. To move it, reopen the invoice, use Void payment on the payment, then change the customer.",
  nextStep: null,
};
export const INVOICE_CUSTOMER_MOVE_UNCLEARED_COPY: {
  message: string;
  nextStep: InvoiceCustomerMoveNextStep | null;
} = {
  message:
    "A payment on this invoice hasn't cleared yet. Use Void payment on it first, then try again.",
  nextStep: null,
};
/** A written-off invoice is locked: the way out is to take the write-off back (W-3625). */
export const INVOICE_CUSTOMER_MOVE_WRITTEN_OFF_COPY: {
  message: string;
  nextStep: InvoiceCustomerMoveNextStep | null;
} = {
  message:
    "This invoice is written off, so its customer can't change. To change that, take the write-off back on the invoice first.",
  nextStep: null,
};

/**
 * The refusal body the API sends (`INVOICE_CUSTOMER_MOVE_REFUSED`). Clients choose their words by `reason`, `detail` and
 * the flags, never by `message` (B986).
 */
export interface InvoiceCustomerMoveRefusalBody {
  code: string;
  reason: InvoiceCustomerMoveRefusal;
  message: string;
  nextStep: InvoiceCustomerMoveNextStep | null;
  /** ORDER_LINKED: the first rule of the order that refused. */
  detail?: InvoiceCustomerMoveOrderDetail;
  /** ORDER_LINKED / OTHER_INVOICE: the order's other live invoice. With `otherStatus`: the one that refused (W-3910). */
  otherInvoice?: { id: string; invoiceNumber: string };
  /** W-3910: the state of `otherInvoice`, an invoice of the same sale that can't move, so nothing moved. */
  otherStatus?: string;
  /** Cash, check or card money is recorded (or still to clear): a void is not the next step. */
  externalPayment?: boolean;
  /** NOT_DRAFT of a sent invoice: the recorded payment has not cleared yet. */
  paymentUncleared?: boolean;
  /** NOT_DRAFT of a sent invoice that holds a credit only: the step is a void (voidInvoice allows it), not Revert. */
  creditOnly?: boolean;
  /** NOT_DRAFT of a PAID counter sale: reopen is refused for it, so the copy names no step. */
  walkInSale?: boolean;
  /** NOT_DRAFT of an order-linked invoice: the move after a reopen is still judged by the order's rules. */
  orderLinked?: boolean;
  /** ORDER_LINKED / ORDER_STATUS: the order's own status (a cancelled or refused order is never going to be delivered). */
  orderStatus?: string;
  /** W-1913 PR-B, ORDER_LINKED / ORDER_STATUS: a route order whose stop is not finished (the order is still on the road). */
  onRoad?: boolean;
  /** W-3620, ORDER_LINKED / ORDER_STATUS: the driver is at the order's stop. */
  atStop?: boolean;
  /** W-2616, NOT_DRAFT of an invoice-led sale: its step, never Revert to draft or Reopen. */
  saleStep?: InvoiceCustomerMoveSaleStep;
}

/** W-2616: what an invoice-led sale says instead of a draft step. */
export type InvoiceCustomerMoveSaleStep = "ASK_ADMIN" | "VOID_PAYMENT" | "VOID_INVOICE";
export const INVOICE_CUSTOMER_MOVE_ASK_ADMIN_MESSAGE = "Ask an admin to change the customer.";
export const INVOICE_CUSTOMER_MOVE_VOID_PAYMENT_FIRST_MESSAGE =
  "Void the payment first, then change the customer.";

/** A closed invoice with no such money (a credit alone does not stop a void) has no draft step. */
export const INVOICE_CUSTOMER_MOVE_CLOSED_MESSAGE =
  "Only a draft invoice can change customer. Void it and create a new one for the right customer.";

/** Shown on a PAID or PARTIAL invoice: a payment keeps it where it is, and the way out is a new invoice. */
export const INVOICE_CUSTOMER_MOVE_PAID_NOTICE =
  "A payment or credit is recorded on this invoice, so it can't move. Void it and create a new one for the right customer.";

/** W-1909: the words of the void flow (move a VOID invoice, then unvoid it under the new customer). */
export const invoiceCustomerMoveVoidNotice = (newName: string): string =>
  `This invoice stays void. After the move, unvoid it to bill ${newName}.`;
export const invoiceCustomerMoveVoidMoved = (newName: string): string =>
  `Moved to ${newName}. It's still void.`;
export const invoiceCustomerMoveVoidReopened = (newName: string): string =>
  `Reopened as a draft for ${newName}. Check it, then send.`;

/** What a refusal says when the invoice is already void: the fact, then the one step left (a new invoice). */
const CREATE_NEW = "Create a new invoice for the right customer.";
const VOID_REFUSAL_FACT: Partial<Record<InvoiceCustomerMoveRefusal, string>> = {
  DELIVERY_BATCH: "This invoice is part of a delivery, so its customer can't change.",
  PAYMENT_RECORDED:
    "A payment or credit is recorded on this invoice, so its customer can't change.",
  CREDIT_MEMO_LINKED: "A credit memo is linked to this invoice, so its customer can't change.",
  LINKED_DOCUMENT: "This invoice is linked to another document, so its customer can't change.",
  COMMISSION_CLAIMED:
    "A sales commission on this invoice was already claimed, so its customer can't change.",
  TOTALS_WOULD_CHANGE:
    "Moving this invoice would change what it bills (tax or currency), so its customer can't change.",
};

/**
 * ORDER_LINKED, one sentence per rule of the order. `fix` says where the user goes next: "ORDER" rules are settled on the
 * order (open it, or just resolve it when already there); "VOID" rules end in a void and a new invoice (an invoice that is
 * already void gets the new-invoice step instead, a till sale its own words).
 */
const ORDER_DETAIL_COPY: Record<
  InvoiceCustomerMoveOrderDetail,
  { fact: (o: string) => string; fix: "ORDER" | "VOID"; ask?: string; voidAsk?: string }
> = {
  ORDER_STATUS: {
    fact: (o) => `${cap(o)} isn't delivered yet, so its customer can't change here.`,
    fix: "ORDER",
    ask: "Finish or cancel the order first, then try again.",
  },
  OTHER_INVOICE: {
    fact: (o) => `${cap(o)} has another live invoice, so this one can't change customer.`,
    fix: "ORDER",
    ask: "They move together: reload this page, then try again.",
  },
  ROUTE: {
    fact: (o) => `${cap(o)} went out on a route, so its customer can't change here.`,
    fix: "VOID",
  },
  STOP_SHARED: {
    fact: () =>
      "This delivery stop also has other orders, so this order can't be moved on its own.",
    fix: "VOID",
    ask: "Void it and bill the right customer.",
  },
  DELIVERY_BATCH: {
    fact: (o) => `${cap(o)} is part of a delivery stop, so its customer can't change here.`,
    fix: "VOID",
  },
  COUNTER_SALE: {
    fact: (o) => `${cap(o)} is a till sale, so its customer can't change.`,
    fix: "VOID",
    ask: "Void it and ring the sale up again for the right customer.",
    voidAsk: "Ring the sale up again for the right customer.",
  },
  RETURN: {
    fact: (o) => `A return is recorded on ${o}, so its customer can't change here.`,
    fix: "VOID",
  },
  CREDIT_NOTE: {
    fact: (o) => `A credit memo is recorded on ${o}, so its customer can't change here.`,
    fix: "VOID",
  },
  TRANSACTION: {
    fact: (o) => `A payment is recorded on ${o}, so its customer can't change here.`,
    fix: "VOID",
  },
  OPEN_REVIEW: {
    fact: (o) =>
      `${cap(o)} has a change request or review flag still open, so its customer can't change yet.`,
    fix: "ORDER",
    ask: "Resolve it, then try again.",
  },
  TEMPLATE: {
    fact: (o) => `${cap(o)} repeats from a template, so its customer can't change here.`,
    fix: "VOID",
  },
  BUYER_PORTAL: {
    fact: (o) => `The customer placed ${o} online, so its customer can't change here.`,
    fix: "VOID",
  },
  TAX_EXEMPTION: {
    fact: (o) =>
      `The new customer's tax status differs from ${o}, so its customer can't change here.`,
    fix: "VOID",
    ask: "Pick a customer with the same tax status, or void this invoice and bill the right customer.",
    voidAsk:
      "Pick a customer with the same tax status, or create a new invoice for the right customer.",
  },
};
function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export interface InvoiceCustomerMoveCopyInput {
  reason: string | undefined;
  /** ORDER_LINKED only. */
  detail?: string;
  /** The invoice's own status; VOID changes what the sentence may ask for. */
  status?: string;
  /** "order": the dialog was opened from the order page, so it never links back to that page. */
  from?: "order";
  /** The picked customer, named by TARGET_INACTIVE. */
  targetName?: string;
  /** The invoice's current customer, named by the four PAID-only refusals (W-1913). */
  oldName?: string;
  /** The refusal body's `externalPayment`: cash, check or card money is recorded, so a void is not the next step. */
  externalPayment?: boolean;
  /** The refusal body's `paymentUncleared` (NOT_DRAFT of a sent invoice). */
  paymentUncleared?: boolean;
  /** The refusal body's `otherInvoice` (ORDER_LINKED / OTHER_INVOICE). */
  otherInvoice?: { id: string; invoiceNumber: string };
  otherStatus?: string;
  /** The refusal body's `creditOnly` and `orderStatus`. */
  creditOnly?: boolean;
  orderStatus?: string;
  /** The refusal body's `walkInSale` and `orderLinked`. */
  walkInSale?: boolean;
  orderLinked?: boolean;
  /** The refusal body's `onRoad` (W-1913 PR-B). */
  onRoad?: boolean;
  atStop?: boolean;
  /** The refusal body's `saleStep` (W-2616). */
  saleStep?: string;
}

/** W-3620: the driver is at the order's stop. Pinned equal to the API's copy by the order-admission spec. */
export const INVOICE_CUSTOMER_MOVE_AT_STOP_MESSAGE =
  "The driver is at this stop now. Try again when they finish.";
/** W-3620: the move took the order off its run and the new customer has no waiting stop there. */
export const INVOICE_CUSTOMER_MOVE_NEEDS_STOP_NOTE = "This order needs a new stop.";
/** W-3620: the `skipReason` of a stop whose last order a move took away. Pinned equal to the API's copy. */
export const INVOICE_CUSTOMER_MOVE_EMPTIED_SKIP_REASON = "Order moved to another customer";

/** W-1913 PR-B S1: the order's stop is not finished. Pinned equal to the API's copy by the order-admission spec. */
export const INVOICE_CUSTOMER_MOVE_ON_THE_ROAD_MESSAGE =
  "This order is still on the road. Move it after it's delivered.";

const isOrderDetail = (d: unknown): d is InvoiceCustomerMoveOrderDetail =>
  typeof d === "string" &&
  (INVOICE_CUSTOMER_MOVE_ORDER_DETAIL_VALUES as readonly string[]).includes(d);

/**
 * W-1909 PR-2: the one sentence and next step a refusal shows, picked by `reason` (and `detail`, status and the page it was
 * opened from), never by the server's message (B986). Undefined for a reason this client does not know: the caller keeps
 * its own line.
 */
/** W-1913: PAYMENT_GROUP on a PAID invoice (the new customer paid): it stays, no "bill again". */
export const INVOICE_CUSTOMER_MOVE_PAID_GROUP_MESSAGE =
  "This payment also covers another invoice, so this invoice stays with the old customer.";

const PAID_ONLY_REFUSALS: readonly InvoiceCustomerMoveRefusal[] = [
  "WHO_PAID",
  "CARD_OR_ONLINE",
  "EXCESS_KEPT",
  "PAID_MONEY_LINKED",
];

export function invoiceCustomerMoveCopy(a: InvoiceCustomerMoveCopyInput):
  | {
      message: string;
      nextStep: InvoiceCustomerMoveNextStep | null;
      openInvoice?: { id: string; invoiceNumber: string };
    }
  | undefined {
  const reason = a.reason as InvoiceCustomerMoveRefusal;
  if (!Object.prototype.hasOwnProperty.call(INVOICE_CUSTOMER_MOVE_COPY, reason)) return undefined;
  if (a.otherInvoice && a.otherStatus) {
    const own = invoiceCustomerMoveCopy({
      ...a,
      status: a.otherStatus,
      otherStatus: undefined,
      from: undefined,
    });
    return {
      message: `${invoiceCustomerMoveOtherStays(a.otherInvoice.invoiceNumber)} ${own!.message}`,
      nextStep: "OPEN_INVOICE",
      openInvoice: a.otherInvoice,
    };
  }
  const isVoid = a.status === "VOID";
  const fromOrder = a.from === "order";
  let copy: { message: string; nextStep: InvoiceCustomerMoveNextStep | null } =
    INVOICE_CUSTOMER_MOVE_COPY[reason];
  if (reason === "NOT_DRAFT" && a.status === "WRITTEN_OFF")
    return INVOICE_CUSTOMER_MOVE_WRITTEN_OFF_COPY;
  if (reason === "NOT_DRAFT" && a.saleStep === "ASK_ADMIN")
    return { message: INVOICE_CUSTOMER_MOVE_ASK_ADMIN_MESSAGE, nextStep: null };
  if (reason === "NOT_DRAFT" && a.saleStep === "VOID_PAYMENT")
    return { message: INVOICE_CUSTOMER_MOVE_VOID_PAYMENT_FIRST_MESSAGE, nextStep: null };
  if (reason === "NOT_DRAFT" && a.saleStep === "VOID_INVOICE")
    return { message: INVOICE_CUSTOMER_MOVE_CLOSED_MESSAGE, nextStep: "VOID_INVOICE" };
  if (
    reason === "NOT_DRAFT" &&
    !a.externalPayment &&
    (a.status === "PAID" || a.status === "PARTIAL" || a.creditOnly === true)
  )
    return { message: INVOICE_CUSTOMER_MOVE_CLOSED_MESSAGE, nextStep: "VOID_INVOICE" };
  if (reason === "NOT_DRAFT" && a.externalPayment === true && a.status === "PAID")
    return a.walkInSale === true
      ? INVOICE_CUSTOMER_MOVE_COUNTER_SALE_COPY
      : a.orderLinked === true
        ? INVOICE_CUSTOMER_MOVE_PAID_REOPEN_ORDER_COPY
        : INVOICE_CUSTOMER_MOVE_PAID_REOPEN_COPY;
  if (reason === "NOT_DRAFT" && a.externalPayment === true)
    return a.paymentUncleared === true
      ? INVOICE_CUSTOMER_MOVE_UNCLEARED_COPY
      : a.status === "PAID"
        ? INVOICE_CUSTOMER_MOVE_PAID_REOPEN_COPY
        : a.status === "PARTIAL"
          ? INVOICE_CUSTOMER_MOVE_EXTERNAL_PAYMENT_COPY
          : INVOICE_CUSTOMER_MOVE_SENT_PAYMENT_COPY;
  if (reason === "ORDER_LINKED" && a.detail === "OTHER_INVOICE" && isVoid) {
    // The order's live invoice is the one to change; this void one stays as a record (never "void the extra invoice").
    const o = a.otherInvoice;
    return {
      message: `This order already has a live invoice${o ? ` (${o.invoiceNumber})` : ""}. Change the customer on that invoice instead. This void invoice stays as a record.`,
      nextStep: o ? null : fromOrder ? "OPEN_INVOICE" : "OPEN_ORDER",
      ...(o ? { openInvoice: o } : {}),
    };
  }
  // An order that is not delivered refuses a void invoice's move whatever is done to the order (cancelling it too), so the
  // only step that works is a new invoice.
  if (reason === "ORDER_LINKED" && a.detail === "ORDER_STATUS" && a.atStop === true)
    return { message: INVOICE_CUSTOMER_MOVE_AT_STOP_MESSAGE, nextStep: null };
  if (reason === "ORDER_LINKED" && a.detail === "ORDER_STATUS" && a.onRoad === true)
    return { message: INVOICE_CUSTOMER_MOVE_ON_THE_ROAD_MESSAGE, nextStep: null };
  if (reason === "ORDER_LINKED" && a.detail === "ORDER_STATUS" && isVoid)
    // A new invoice is the step only when the order is over; while it is still open the order is where to go.
    return a.orderStatus === "CANCELLED" || a.orderStatus === "REFUSED"
      ? {
          message: `${ORDER_DETAIL_COPY.ORDER_STATUS.fact("this invoice's order")} ${CREATE_NEW}`,
          nextStep: null,
        }
      : {
          message:
            "This invoice belongs to an order that is still open, so it can't move on its own. Open the order to change it.",
          nextStep: "OPEN_ORDER",
        };
  if (reason === "ORDER_LINKED" && isOrderDetail(a.detail)) {
    const d = ORDER_DETAIL_COPY[a.detail];
    const fact = d.fact(fromOrder ? "this order" : "this invoice's order");
    if (d.fix === "ORDER")
      copy = { message: `${fact} ${d.ask}`, nextStep: fromOrder ? null : "OPEN_ORDER" };
    else if (fromOrder)
      copy = {
        message: `${fact} Open the invoice to void it and bill the right customer.`,
        nextStep: "OPEN_INVOICE",
      };
    else if (isVoid) copy = { message: `${fact} ${d.voidAsk ?? CREATE_NEW}`, nextStep: null };
    else
      copy = {
        message: `${fact} ${d.ask ?? "Void this invoice and bill the right customer."}`,
        nextStep: "VOID_INVOICE",
      };
  } else if (reason === "ORDER_LINKED" && fromOrder) {
    copy = { ...copy, nextStep: "OPEN_INVOICE" }; // an older server sends no detail: still no link to the page the user is on
  } else if (isVoid && reason === "FILED_PERIOD") {
    copy = INVOICE_CUSTOMER_MOVE_VOID_FILED_PERIOD_COPY;
  } else if (isVoid && VOID_REFUSAL_FACT[reason]) {
    copy = { message: `${VOID_REFUSAL_FACT[reason]} ${CREATE_NEW}`, nextStep: null };
  }
  if (reason === "TARGET_INACTIVE" && a.targetName)
    copy = { ...copy, message: invoiceCustomerMoveInactiveMessage(a.targetName) };
  if (
    a.externalPayment === true &&
    (reason === "PAYMENT_RECORDED" || copy.nextStep === "VOID_INVOICE")
  )
    return INVOICE_CUSTOMER_MOVE_EXTERNAL_PAYMENT_COPY;
  const paidGroup = reason === "PAYMENT_GROUP" && a.status === "PAID";
  if (paidGroup) copy = { message: INVOICE_CUSTOMER_MOVE_PAID_GROUP_MESSAGE, nextStep: null };
  const oldName = a.oldName;
  if (oldName && (paidGroup || PAID_ONLY_REFUSALS.includes(reason)))
    copy = { ...copy, message: copy.message.replace(/the old customer/g, () => oldName) };
  // A void invoice has no "void it" step left to offer.
  return isVoid && copy.nextStep === "VOID_INVOICE" ? { ...copy, nextStep: null } : copy;
}

/**
 * W-1909 PR-3 (owner 2026-12-10, "One step, admins only"): an admin moves a SENT, unpaid invoice to another customer in
 * one step. It goes back to draft under the new customer; the old customer keeps the copy already sent. `sentOn` is the
 * date text of its last email; absent = never emailed, so nothing is said about a copy (W-3650).
 */
export const invoiceCustomerMoveSentMoved = (
  newName: string,
  oldName: string,
  sentOn?: string,
): string =>
  `Moved to ${newName} and returned to draft. ${sentOn ? `${oldName} already has the copy sent on ${sentOn}. ` : ""}Send this one to ${newName}.`;
export const invoiceCustomerMoveSentBackLabel = (oldName: string): string =>
  `Move back to ${oldName}`;
export const invoiceCustomerMoveSentUndone = (oldName: string): string =>
  `Back to ${oldName}, as a draft. Send it if ${oldName} should have it.`;
/** Before the click, on the one-step path only (lead ruling e). */
export const INVOICE_CUSTOMER_MOVE_ONE_STEP_NOTICE =
  "This invoice goes back to draft under the new customer. Review it, then issue it again.";
/** For staff who are not admins, after the sent sentence (apple-ux P11). Dialog copy only. */
export const INVOICE_CUSTOMER_MOVE_ADMIN_HINT = "An admin can move it in one step.";
/** The example in the optional reason field of a move (apple-ux P10). */
export const INVOICE_CUSTOMER_MOVE_REASON_EXAMPLE = "For example: billed to the wrong account";

/** W-1913: Who paid (asked with no default); only NEW_CUSTOMER moves a PAID invoice. */
export const invoiceCustomerMoveWhoPaidQuestion = (amount: string): string => `Who paid ${amount}?`;
/** W-1949 (c): the question when the invoice holds no money to name (a zero total), so it never reads "Who paid $0.00?". */
export const INVOICE_CUSTOMER_MOVE_WHO_PAID_NO_AMOUNT = "Who paid this invoice?";
export const INVOICE_CUSTOMER_MOVE_PAID_BY_LABELS: Record<InvoiceCustomerMovePaidBy, string> = {
  NEW_CUSTOMER: "The new customer",
  OLD_CUSTOMER: "The old customer",
  NOT_SURE: "Not sure",
};
/** The answer buttons name the customers: "{new} paid", "{old} paid", "Not sure". */
export const invoiceCustomerMovePaidByLabel = (
  by: InvoiceCustomerMovePaidBy,
  names: { oldName: string; newName: string },
): string =>
  by === "NEW_CUSTOMER"
    ? `${names.newName} paid`
    : by === "OLD_CUSTOMER"
      ? `${names.oldName} paid`
      : "Not sure";
export const INVOICE_CUSTOMER_MOVE_NOT_SURE_HINT =
  "Check the check number, reference or check image on this invoice's payments, then choose again.";
export const invoiceCustomerMoveCheckNotice = (newName: string): string =>
  `If this check bounces later, the fee and the balance will be on ${newName}.`;

/** W-3910: an Undo met money taken after the move. */
export const invoiceCustomerMoveUndoRecorded = (invoice: string): string =>
  `Something was recorded on ${invoice} after the move, so it can't move back on its own. Use Change and say who paid.`;

/** W-3910: the sale moves as one. What the dialog lists before the press, and says after it. */
export const invoiceCustomerMoveOtherStays = (invoiceNumber: string): string =>
  `${invoiceNumber} can't move yet, so nothing moved.`;
export const invoiceCustomerMoveTogetherTitle = (newName: string): string =>
  `These move together to ${newName}`;
export const INVOICE_CUSTOMER_MOVE_PAYMENTS_STAY = "Payments stay on these invoices.";
export const invoiceCustomerMoveRestGoes = (newName: string): string =>
  `What is still to be delivered goes to ${newName}.`;
export const invoiceCustomerMoveBackToDraft = (invoiceNumber: string, newName: string): string =>
  `${invoiceNumber} goes back to draft. Send it again to ${newName}.`;
export const invoiceCustomerMoveVoidStays = (invoiceNumber: string): string =>
  `${invoiceNumber} is void and stays where it is.`;
export const invoiceCustomerMoveTogetherMoved = (invoices: number, newName: string): string =>
  `Moved ${invoices} invoices and the order to ${newName}.`;
/** After an Undo: the sale's other invoices that were issued are drafts now. */
export const invoiceCustomerMoveUndoDrafts = (numbers: string[], oldName: string): string =>
  numbers.length === 1
    ? `${numbers[0]} is a draft again. Send it if ${oldName} should have it.`
    : `${numbers.join(", ").replace(/, ([^,]*)$/, " and $1")} are drafts again. Send them if ${oldName} should have them.`;

/** W-1949: a list row of an invoice moved in from another customer (staff reads only). `null`/absent = never moved in. */
export interface InvoiceMovedFrom {
  customerId: string;
  businessName: string;
}
