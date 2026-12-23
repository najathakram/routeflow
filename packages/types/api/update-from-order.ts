import type { API_ERROR_CODES, ApiErrorCode } from "./error-codes";

// ─── B1659 PR-C1: "Update from order" on a draft invoice (panel 2026-12-04, O2 amended, test list C1-1..C1-22) ─
//
// The review sheet: staff see every line of the draft beside its order line and choose, row by row, which figures
// stand. Nothing is preselected (chair ruling); the server re-checks every choice and the three expected values
// under the order lock (L-400), and never sends the invoice.

/** How a row of the sheet relates the draft to its order. */
export const UPDATE_FROM_ORDER_ROW_KIND_VALUES = [
  /** Linked or paired, same quantity, stored subtotal and pack: nothing to choose. */
  "MATCH",
  /** One invoice line pairs one order line but the figures differ: KEEP_INVOICE or USE_ORDER. */
  "DIFFERS",
  /** An order line the draft does not bill yet ("Will be added"): no choice. */
  "WILL_ADD",
  /** A hand-added fee line (no product, no order line name): kept as it is with its tax; no choice. */
  "KEPT_FEE",
  /** Several invoice lines bill one order line: USE_ORDER only (one linked line replaces them). */
  "GROUP",
  /** An invoice product line no order line pairs with: KEEP_AS_EXTRA or REMOVE, never ticked for you. */
  "UNPAIRED",
] as const;
export type UpdateFromOrderRowKind = (typeof UPDATE_FROM_ORDER_ROW_KIND_VALUES)[number];

export const UPDATE_FROM_ORDER_CHOICE_VALUES = [
  /** Keep the invoice line's figures; they are written back to the order line. */
  "KEEP_INVOICE",
  /** Bill the order line's stored figures. */
  "USE_ORDER",
  /** Keep an unpaired invoice line; the order gains a line for it. */
  "KEEP_AS_EXTRA",
  /** Take an unpaired invoice line off the draft. */
  "REMOVE",
] as const;
export type UpdateFromOrderChoice = (typeof UPDATE_FROM_ORDER_CHOICE_VALUES)[number];

/**
 * Why a draft cannot be updated from its order: the preview's `refusal.reason`, and the `reason` of a 409
 * `UPDATE_FROM_ORDER_NOT_ALLOWED` on the apply. Nothing is written.
 */
export const UPDATE_FROM_ORDER_REFUSAL_VALUES = [
  /** A payment row of any method (cash, credit memo, deposit, a pending check) is on the invoice. */
  "PAYMENT",
  /** Only a draft is updated from its order; a sent invoice changes by a credit memo or a void. */
  "NOT_DRAFT",
  /** The invoice has no order. */
  "NO_ORDER",
  /** The invoice is part of a delivery batch. */
  "BATCH",
  /** The invoice is one of a group of invoices. */
  "GROUP",
  /** A credit memo or a return names one of its lines. */
  "CITED",
  /** The update would lower an invoice that has a credit memo naming no line. */
  "CREDITED_TOTAL",
  /** Another invoice of the same order is written off. */
  "WRITTEN_OFF",
  /** Another live invoice of the order has a product or custom line that pairs with no single order line. */
  "UNLINKED_ELSEWHERE",
] as const;
export type UpdateFromOrderRefusal = (typeof UPDATE_FROM_ORDER_REFUSAL_VALUES)[number];

/** The real next step a refusal names, so the web renders a control for it (beta O-09). */
export const UPDATE_FROM_ORDER_NEXT_STEP_VALUES = [
  "OPEN_PAYMENTS",
  "CREDIT_MEMO",
  "OPEN_ORDER",
  "OPEN_INVOICE",
] as const;
export type UpdateFromOrderNextStep = (typeof UPDATE_FROM_ORDER_NEXT_STEP_VALUES)[number];

/** The ONE step an order-edit refusal names: the sheet that cures it, or the invoice itself (lens-1636). */
export const ORDER_EDIT_NEXT_STEP_VALUES = ["UPDATE_FROM_ORDER", "CHANGE_INVOICE"] as const;
export type OrderEditNextStep = (typeof ORDER_EDIT_NEXT_STEP_VALUES)[number];

export interface UpdateFromOrderRefusalBody {
  reason: UpdateFromOrderRefusal;
  /** Null where there is no step to offer (no order). */
  nextStep: UpdateFromOrderNextStep | null;
  /** Plain words for the person, naming the next step. */
  message: string;
}

export interface UpdateFromOrderFigures {
  qty: number;
  unitPrice: number;
  /** The stored subtotal, never re-derived. */
  subtotal: number;
}

/**
 * One row of the sheet. `key` is `order:<orderItemId>` for a row with an order line, `invoice:<invoiceItemId>`
 * for an UNPAIRED or KEPT_FEE row.
 */
export interface UpdateFromOrderRow {
  key: string;
  kind: UpdateFromOrderRowKind;
  description: string;
  /** The invoice line (a GROUP row: its lines summed, `invoiceLines` lists them). Null on WILL_ADD. */
  invoice: UpdateFromOrderFigures | null;
  invoiceLines?: UpdateFromOrderFigures[];
  /** What the draft would bill from the order line (its target minus `billedElsewhere`). Null without one. */
  order: UpdateFromOrderFigures | null;
  /** Units other live invoices of the order already bill. */
  billedElsewhere: number;
  /** The choices this row takes; empty for MATCH, WILL_ADD and KEPT_FEE. */
  allowed: UpdateFromOrderChoice[];
  /** The choice the server used for the totals; null when none was passed (never preselected). */
  choice: UpdateFromOrderChoice | null;
  /** How the order total moves under `choice`; null without a choice. */
  orderDelta: number | null;
  /** True when `choice` lowers the order line, so the sheet lists it first (beta O-22). */
  lowersOrderLine: boolean;
}

/** W-2783: another live invoice of the sale whose total the same save changes, or that can't follow the order. */
export interface UpdateFromOrderOtherInvoice {
  invoiceId: string;
  invoiceNumber: string;
  totalNow: number;
  newTotal: number;
  /** It stays as it is: `newTotal` is `totalNow`. The save's answer names it too (`invoicesLeftAsIs`). */
  staysAsIs?: true;
}

export interface UpdateFromOrderPreview {
  invoiceId: string;
  invoiceNumber: string;
  orderId: string | null;
  orderNumber: string | null;
  refusal: UpdateFromOrderRefusalBody | null;
  rows: UpdateFromOrderRow[];
  /** The draft was emailed before (and reverted); the apply never sends it again. */
  previouslySent: boolean;
  invoiceTotalNow: number;
  /** Server-computed for the choices passed (tax included); null until every DIFFERS, GROUP and UNPAIRED row has one. */
  newInvoiceTotal: number | null;
  orderTotalNow: number;
  orderTotalAfter: number | null;
  /** Echo as `expectedUpdatedAt` on the apply. */
  updatedAt: string;
  /** The order is out of step by the rule Send uses (isOrderInStep), read before this request writes anything. */
  outOfStep: boolean;
  /** Saved with an order edit only: the sale's other invoices that change or can't follow. Absent when none does. */
  otherInvoices?: UpdateFromOrderOtherInvoice[];
}

/** POST /invoices/:id/update-from-order/preview — choices may be partial. Writes nothing. */
export interface UpdateFromOrderPreviewRequest {
  choices?: Record<string, UpdateFromOrderChoice>;
}

/**
 * POST /invoices/:id/update-from-order — a choice for every DIFFERS, GROUP and UNPAIRED row, plus the preview's
 * three values. A missing choice is a 409 UPDATE_FROM_ORDER_CHOICE_MISSING (`keys` names the rows); a value that no
 * longer matches is a 409 UPDATE_FROM_ORDER_STALE; an absent value is a 400.
 */
export interface UpdateFromOrderApply {
  choices: Record<string, UpdateFromOrderChoice>;
  expectedUpdatedAt: string;
  expectedNewTotal: number;
  expectedOrderTotal: number;
  /** Saved with an order edit only: the preview's `otherInvoices`. Absent (none listed, or an older page) = not compared. */
  expectedOtherInvoices?: UpdateFromOrderOtherInvoice[];
}

/**
 * B1659 C1b (SA amendments 3 and 4): a staff order edit refused with 409 ORDER_INVOICES_NEED_REVIEW carries the plan
 * of the edited lines, built in the edit's own transaction before it rolled back. Drivers and buyers get no preview.
 * A confirm that went stale (409 UPDATE_FROM_ORDER_STALE) carries a fresh one the same way.
 */
export interface OrderInvoicesNeedReviewBody {
  code:
    | typeof API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW
    | typeof API_ERROR_CODES.UPDATE_FROM_ORDER_STALE;
  message: string;
  invoicePreview?: UpdateFromOrderPreview;
}

/**
 * The dry run (amendment 4): `PATCH /orders/:id/items` with the same items and `invoiceUpdate: { invoiceId, choices,
 * dryRun: true }`. The edit and the choices run through the one builder and always roll back: nothing is written or
 * emitted, no revision is consumed, and any idempotency key is ignored. Staff only.
 */
export interface UpdateFromOrderDryRunBlock {
  /** The refusal preview's `invoiceId`: a DRAFT of this order. */
  invoiceId: string;
  choices: Record<string, UpdateFromOrderChoice>;
  dryRun: true;
}

/**
 * The confirm: `PATCH /orders/:id/items` re-sends the refused edit's own body (items, `expectedRevisionNumber`) plus
 * this block as `invoiceUpdate`, with the dry run's values. Under the billing lock the server rebuilds the plan and
 * checks the revision, `expectedUpdatedAt` and both totals (roundMoney equality); any mismatch is a 409
 * UPDATE_FROM_ORDER_STALE carrying a fresh `invoicePreview`, with nothing written. The edit and the update land
 * together or not at all.
 */
export interface UpdateFromOrderConfirmBlock extends UpdateFromOrderApply {
  /** The refusal preview's `invoiceId`: a DRAFT of this order. */
  invoiceId: string;
  dryRun?: false;
}

/** `invoiceUpdate` on `PATCH /orders/:id/items`: a dry run or the confirm. */
export type UpdateFromOrderInvoiceBlock = UpdateFromOrderDryRunBlock | UpdateFromOrderConfirmBlock;

/** The dry run's 200 body. `wouldRefuse` is the code the real save would get (null = it would land). */
export interface UpdateFromOrderDryRunResult {
  dryRun: true;
  invoicePreview: UpdateFromOrderPreview;
  wouldRefuse: ApiErrorCode | null;
}

export interface UpdateFromOrderResult {
  invoiceId: string;
  invoiceTotal: number;
  orderTotal: number;
  previouslySent: boolean;
}
