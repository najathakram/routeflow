// ─── B1659 PR-C1: "Update from order" on a draft invoice (panel 2026-12-04, O2 amended) ─────────────────
//
// The review sheet: staff see every line where the invoice and its order differ and choose, line by line, which
// figures stand. Nothing is preselected (chair ruling); the server re-checks every choice and the expected total
// under the order lock, and never sends the invoice.

/** Per differing line: keep the invoice's figures (written back to the order line) or use the order's. */
export const UPDATE_FROM_ORDER_CHOICE_VALUES = ["KEEP_INVOICE", "USE_ORDER"] as const;
export type UpdateFromOrderChoice = (typeof UPDATE_FROM_ORDER_CHOICE_VALUES)[number];

/**
 * Why the invoice cannot be updated from its order. A preview answers these as `refusal`; the apply answers them
 * (and STALE / CHOICE_MISSING) as the `reason` of a 409 with `code: UPDATE_FROM_ORDER_REFUSED`. Nothing written.
 */
export const UPDATE_FROM_ORDER_REFUSAL_VALUES = [
  /** A payment, credit or deposit is recorded on the invoice (any method, pending included). */
  "PAYMENT_RECORDED",
  /** The invoice is part of a delivery batch. */
  "DELIVERY_BATCH",
  /** The invoice is one of a group of invoices. */
  "INVOICE_GROUP",
  /** A credit memo or a return names one of its lines. */
  "CREDITED_LINE",
  /** Another invoice of the same order is written off. */
  "WRITTEN_OFF_SIBLING",
  /** Only a draft is updated from its order; a sent invoice is changed by a credit memo or a void. */
  "NOT_DRAFT",
  /** The invoice has no order to update from. */
  "NO_ORDER",
] as const;
export type UpdateFromOrderRefusal = (typeof UPDATE_FROM_ORDER_REFUSAL_VALUES)[number];

/** Apply-only 409 reasons: the invoice or its total moved since the preview, or a differing line has no choice. */
export const UPDATE_FROM_ORDER_APPLY_REASON_VALUES = [
  ...UPDATE_FROM_ORDER_REFUSAL_VALUES,
  "STALE",
  "CHOICE_MISSING",
] as const;
export type UpdateFromOrderApplyReason = (typeof UPDATE_FROM_ORDER_APPLY_REASON_VALUES)[number];

/** The real next step a refusal names, so the web renders a control for it (beta O-09). */
export const UPDATE_FROM_ORDER_NEXT_STEP_VALUES = [
  "CREDIT_MEMO",
  "VOID",
  "OPEN_ORDER",
  "RELOAD",
  "CHOOSE",
] as const;
export type UpdateFromOrderNextStep = (typeof UPDATE_FROM_ORDER_NEXT_STEP_VALUES)[number];

export interface UpdateFromOrderRefusalBody {
  code: UpdateFromOrderRefusal;
  next: UpdateFromOrderNextStep;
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
 * One line where the invoice and the order differ. `key` is `order:<orderItemId>` for an order line (with or
 * without an invoice line), `invoice:<invoiceItemId>` for an invoice line no order line pairs with (each settled
 * on its own; USE_ORDER takes it off the invoice).
 */
export interface UpdateFromOrderDiffering {
  key: string;
  description: string;
  invoice: UpdateFromOrderFigures | null;
  order: UpdateFromOrderFigures | null;
  /** Units another live invoice of the order already bills; the draft bills the rest of the order line. */
  billedElsewhere: number;
  /** True when KEEP_INVOICE lowers the order line (qty or subtotal), so the sheet says so before the click (O-22). */
  lowersOrder: boolean;
  /** The choice the server used for the *After totals; null when none was passed. */
  choice: UpdateFromOrderChoice | null;
}

/** An order line the invoice does not carry yet ("Will be added"); its qty is what the draft will bill. */
export interface UpdateFromOrderWillAdd {
  orderItemId: string;
  description: string;
  qty: number;
  unitPrice: number;
  subtotal: number;
}

export interface UpdateFromOrderPreview {
  invoiceId: string;
  invoiceNumber: string;
  orderId: string | null;
  orderNumber: string | null;
  refusal: UpdateFromOrderRefusalBody | null;
  differing: UpdateFromOrderDiffering[];
  willAdd: UpdateFromOrderWillAdd[];
  /** Fee and NSF lines: never touched, listed so the totals add up. */
  untouched: Array<{ description: string; subtotal: number }>;
  invoiceTotalNow: number;
  /** Server-computed for the choices passed (tax included); null while a differing line has no choice. */
  invoiceTotalAfter: number | null;
  orderTotalNow: number;
  orderTotalAfter: number | null;
  /** Echo as `expectedUpdatedAt` on the apply. */
  updatedAt: string;
}

/** POST /invoices/:id/update-from-order/preview (body) — choices may be partial. */
export interface UpdateFromOrderPreviewRequest {
  choices?: Record<string, UpdateFromOrderChoice>;
}

/** POST /invoices/:id/update-from-order — every differing key needs a choice. */
export interface UpdateFromOrderApply {
  choices: Record<string, UpdateFromOrderChoice>;
  expectedUpdatedAt: string;
  /** The preview's `invoiceTotalAfter`; a different server figure is a 409 STALE. */
  expectedInvoiceTotal: number;
}

export interface UpdateFromOrderResult {
  invoiceId: string;
  invoiceTotal: number;
  orderTotal: number;
}
