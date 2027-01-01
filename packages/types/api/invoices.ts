import type { API_ERROR_CODES } from "./error-codes";
import type { InvoiceAddressSnapshot } from "./invoice-address";
import type { ExcessHold } from "./order-edit-invoice-out-of-step";
import type { MovedPrice } from "./moved-prices";

/**
 * SA-1029: the per-piece price printed beside a pack line (display only; never stored, summed or multiplied back).
 * `unit` is the lowercase base word ("pc", "bag"). The ONE declaration: pricing, the buyer wire and the web client reuse it.
 */
export interface PerBaseUnit {
  price: number;
  unit: string;
}

// ─── Invoice KPI summary (B12) ─────────────────────────────────────────────
//
// `GET /invoices/kpi-summary?today=YYYY-MM-DD` — the invoices page's six KPI
// tiles, computed server-side over the tenant's whole OPEN set (never a
// capped `limit: 999` fetch-all-then-reduce, which silently drops whichever
// rows page 1000+ would have held — see .claude/pipeline/2026-09-07-F16-list-caps).

export interface InvoiceKpiSummary {
  totalOutstanding: number;
  overdue: number;
  dueToday: number;
  dueIn30: number;
  avgDays: number;
  awaitingConfirmationCount: number;
}

// ─── Bulk price adjustment refusals (B1051 / B1058) ────────────────────────
//
// `POST /invoices/:id/price-adjustment` with scope ALL_CUSTOMER_SINCE. Two structured bodies the invoice
// page renders from fixed copy (B980: never the server `message`):
//   400 PRICE_ADJUSTMENT_OVERPAYS — a re-price would leave invoices overpaid (confirmed payments above the
//        new total); nothing was written. `overpaid` is ALWAYS present: the bulk pre-flight collects every
//        offender across the batch, SINGLE scope and a bulk first-invoice race carry exactly one entry.
//   409 PRICE_ADJUSTMENT_PARTIAL — a race stopped the run after >= 1 invoice committed. `applied` are
//        invoice ids; exactly one of `refused` (that invoice was refused in its transaction) or `syncFailed`
//        (that invoice committed, then its follow-up sync of order totals and commissions threw; it is also
//        in `applied`) is present;
//        `skipped` were never attempted. Re-running the same request finishes them.

export interface PriceAdjustmentOverpaidInvoice {
  invoiceId: string;
  invoiceNumber: string | null;
  paid: number;
  newTotal: number;
  overpaidBy: number;
}

/**
 * W-3095: every bulk refusal made BEFORE any write (whatever its status and code) also carries these: the targets
 * that can't change, and how many of the others can. Re-sending the request with their ids in `leaveOutInvoiceIds`
 * writes the others.
 */
export interface PriceAdjustmentCannotChange {
  invoiceId: string;
  invoiceNumber: string | null;
  code: string;
  overpaidBy?: number;
}

/** W-3907: a return's credit memo that was replaced because the price of the returned goods changed. */
export interface PriceAdjustmentMemo {
  old: string;
  /** Null: at the new price the goods are worth nothing, so no new memo was made. */
  new: string | null;
  from: number;
  to: number;
}

/** W-3907: before a price change, the numbers of the memos that follow the price and of those that keep their amount. */
export interface ReturnMemos {
  follow: string[];
  stay: string[];
}

/** W-3907: a memo that kept its amount, what the goods are worth at the new price, and why it stayed. */
export interface PriceAdjustmentKeptMemo {
  number: string;
  amount: number;
  atNewPrice: number;
  reason: "TYPED" | "APPROVED_LOWER" | "USED" | "OTHER";
}

export interface PriceAdjustmentCannotChangeFields {
  cannotChange: PriceAdjustmentCannotChange[];
  canChange: number;
}

export interface PriceAdjustmentOverpaysBody {
  code: typeof API_ERROR_CODES.PRICE_ADJUSTMENT_OVERPAYS;
  message: string;
  overpaid: PriceAdjustmentOverpaidInvoice[];
}

export interface PriceAdjustmentPartialBody {
  code: typeof API_ERROR_CODES.PRICE_ADJUSTMENT_PARTIAL;
  message: string;
  applied: string[];
  refused?: { invoiceId: string; invoiceNumber: string | null; code: string; message: string };
  syncFailed?: { invoiceId: string; invoiceNumber: string | null };
  skipped: string[];
  /** W-2012: false when the stop was on the invoice the operator is on; a repeat would change nothing. */
  canRepeat?: boolean;
}

/** SA-827: how an invoice line reads. "pieces" = the customer's invoice unit is the base piece; "legacy" = today's layout. */
export interface InvoiceDisplayUnitView {
  kind: "legacy" | "pieces";
  label: string | null;
}

// ─── Editing an issued invoice in place (SA-1508) ──────────────────────────
//
// The invoice detail carries `editAction` and `editBlocked`, computed by the server for the viewing user
// (apps/api/src/invoices/invoice-edit-policy.ts). The clients render them and never re-derive:
//   EDIT       the Edit button opens the edit screen;
//   EDIT_ORDER the invoice comes from an order, so Edit goes to the order (the order edit restates the invoice);
//   null       the invoice cannot be edited now; `editBlocked.reason` says why.
// The PATCH refuses with 409 INVOICE_EDIT_REFUSED and the same reason, before any write.

export const INVOICE_EDIT_ACTION_VALUES = ["EDIT", "EDIT_ORDER"] as const;
export type InvoiceEditAction = (typeof INVOICE_EDIT_ACTION_VALUES)[number];

export const INVOICE_EDIT_BLOCK_REASONS = [
  "ORDER_LINKED",
  "PART_OF_ORDER",
  "ORDER_REOPENED_AFTER_PAYMENT",
  "NOT_ADMIN",
  "PENDING_PAYMENT",
  "PAID",
  "CREDIT",
  "VOID",
  "WRITTEN_OFF",
  "FILED",
  "ISSUE_DATE",
  "DEPOSIT",
  "ZERO_TOTAL",
  "UNIT_LINE",
  "TOTAL_NOT_FROM_LINES",
] as const;
export type InvoiceEditBlockReason = (typeof INVOICE_EDIT_BLOCK_REASONS)[number];

export interface InvoiceEditBlocked {
  reason: InvoiceEditBlockReason;
  /** Set when the invoice comes from an order (ORDER_LINKED, PART_OF_ORDER, and NOT_ADMIN's "Edit order" button). */
  orderId?: string | null;
  orderNumber?: string | null;
  /** W-2635, `CREDIT` only: the save would take the total below this much already credited. */
  creditedTotal?: number;
  /** W-2635, `CREDIT` only: the invoice is a draft, so there is no "give credit" step to name. */
  draft?: boolean;
}

export interface InvoiceEditFields {
  editAction: InvoiceEditAction | null;
  editBlocked: InvoiceEditBlocked | null;
  /**
   * The verified flat rate an issued invoice's rate-0 goods lines are saved at (the screen shows and sends it); null on a
   * DRAFT, an order-linked invoice, or when the stored tax already reproduces. One source for both screens.
   */
  restampRate: number | null;
  /** IF-2.13: the tenant's issued-edit switch (staff only; absent for a customer). The issued editor opens only when true. */
  issuedEditOn?: boolean;
  /** W-3703: the save's own test: this person may change this invoice's addresses, on any status (staff only). */
  addressesEditable?: boolean;
  /** W-3138: the lines something was credited or returned on (staff only): never offered a family price. */
  creditedLineIds?: string[];
  /** W-3907: staff only, and only when something was credited on a line. */
  returnMemos?: ReturnMemos;
  /** W-3907: staff only: "Adjust prices" is open (the save's own rule). */
  pricesOpen?: boolean;
  /** W-3621: after a customer change, each line's price before and this customer's own (staff only). */
  movedPrices?: MovedPrice[];
  /** IF-1S.5 PR 5b: the server's test for the "Void sale" menu item (an open invoice-led sale invoice; staff only). Never derived here. */
  voidSaleOffered?: boolean;
  /** W-2592: the save's own test: this person may change this draft's lines here before delivery (staff, an order's draft only). */
  linesEditableBeforeDelivery?: boolean;
  /** W-2627: the server's test for "Issue invoice" on a saved invoice-first draft (staff only). Never derived here. */
  issueSaleOffered?: boolean;
  /** W-2860: this draft's sale was saved as "deliver later": its goods are already out of stock (staff only). */
  deliverLater?: boolean;
  /** W-2860: voiding this draft cancels its sale and puts the goods and used credit back (staff only). */
  voidCancelsSale?: boolean;
  /** W-3319: on a void invoice, the goods of its sale that are still booked out of stock (staff only); null = none. */
  goodsStillOut?: GoodsStillOut | null;
  /** The order's edit revision on a draft invoice (staff only), sent back as `expectedOrderRevisionNumber`. */
  orderRevisionNumber?: number;
}

/** W-3319: per product, the `pieces` a voided sale still has booked out of stock. */
export interface GoodsStillOut {
  orderId: string;
  orderNumber: string | null;
  products: Array<{
    id: string;
    name: string;
    unit: string;
    unitsPerBox: number | null;
    pieces: number;
  }>;
  /** More of this order's goods are out, but how many isn't known, so they aren't in `products`. */
  othersUnknown?: boolean;
}

/** W-2860, on the answer of a void: the invoice is void, its deliver-later sale was not cancelled and its goods are still out. */
export interface VoidInvoiceResult {
  saleNotCancelled?: boolean;
}

/** W-2860, on the answer of "Mark delivered": what a voided invoice of the sale had billed, now on a draft to check. */
export interface IssueSaleResult {
  leftAsDraft?: Array<{ id: string; invoiceNumber: string; total: number }>;
}

/** Why a money edit asks for consent: the tax was worked out the old way, or the stored total is not what the lines add up to. */
export const INVOICE_EDIT_CONSENT_CAUSES = ["OLDER_TAX", "TOTAL_NOT_FROM_LINES"] as const;
export type InvoiceEditConsentCause = (typeof INVOICE_EDIT_CONSENT_CAUSES)[number];

/**
 * The figures of a 409 INVOICE_EDIT_REFUSED whose reason is TOTAL_NOT_FROM_LINES (merged into the body). `difference` is
 * stored minus new, rounded by the server: positive = "Add a line for the difference", negative = "Add an invoice discount".
 */
export interface InvoiceEditConsentBody {
  storedTotal: number;
  newTotal: number;
  difference: number;
  storedTax: number;
  newTax: number;
  cause: InvoiceEditConsentCause;
}

/** PATCH /invoices/:id `acceptLineTotal`: the two figures the dialog showed, echoed back to confirm. */
export interface AcceptLineTotal {
  storedTotal: number;
  newTotal: number;
  /** The tax half of the same dialog; optional (omitted: the echo confirms only a save whose tax does not move). */
  storedTax?: number;
  newTax?: number;
}

/**
 * IF-2p (invoice-first PR 18): the read-only "What changes" answer for an edit body, before anything is written. Figures
 * are the save's own (the same planner), so a save of the same body matches them to the cent; the save still recomputes
 * under its locks (a payment between the two moves only the save). `route` is how the change is carried:
 * `in_place` (the invoice itself), `through_order` (an order-linked invoice: the order's line edit), `credit_note` (the new
 * total is below what was paid: `excess`), `dated_note` (a line's sale sits in a filed, locked period: `periodKey`).
 * `stockEffect` lists each product's quantity change; a billing correction never moves stock by itself, so every row is
 * `applied: false`. Figures are null on `through_order` (the order edit states its own).
 */
export const INVOICE_EDIT_ROUTE_VALUES = [
  "in_place",
  "through_order",
  "credit_note",
  "dated_note",
] as const;
export type InvoiceEditRoute = (typeof INVOICE_EDIT_ROUTE_VALUES)[number];

export interface InvoiceEditPreview {
  route: InvoiceEditRoute;
  orderId: string | null;
  periodKey: string | null;
  /** Who owns stock for this document: the order behind it, or nobody (an order-less invoice). */
  stockOwner: "order" | "none";
  statusBefore: string;
  statusAfter: string | null;
  totalBefore: number;
  totalAfter: number | null;
  subtotalAfter: number | null;
  taxBefore: number;
  taxAfter: number | null;
  /** taxAfter minus taxBefore, at the invoice's stored rates. */
  taxDifference: number | null;
  /** Confirmed payments (and applied credit) on the invoice now. */
  paid: number;
  balanceAfter: number | null;
  /** W-3415: the second invoice the save makes for what was added; the figures above are this invoice's alone. */
  goodsInvoice?: { total: number; owed: number };
  /** How far the new total falls below what was paid (0 when it does not). */
  excess: number;
  /** W-2600: what the save would keep as customer credit on a paid invoice with no order; absent when none. */
  creditCreated?: number;
  /** W-3415: what of the credit and memos on a pay-out invoice the save would give back; absent when none. */
  creditReturned?: number;
  /** W-1884: the sum of the live (non-void) credit memos already made from this invoice; `excess` is net of it. */
  creditedBefore: number;
  /**
   * W-1757: the reason the SAVE would refuse this body (an `InvoiceEditBlockReason`, or the credit-limit code), from
   * the save's own judge; null when it would pass. Same meaning as `SaleEditAnswerPreview.wouldRefuse`. A consent ask
   * (total not from lines) is never a refusal: it is null here and the save's 409 opens the consent step.
   */
  wouldRefuse: string | null;
  /** The numbers behind a credit-limit `wouldRefuse`, or the reason again; null when nothing would be refused. */
  refusal: { reason?: string; limit?: number; exposure?: number; creditedTotal?: number } | null;
  /** Whether the save would re-sync commission (the total moves) and the regulated ledger (a regulated line moves). */
  resyncs: { commission: boolean; ledger: boolean };
  /** Per line whose quantity changes; never applied by the edit (`stockOwner` applies stock, if anyone does). */
  stockEffect: Array<{
    productId: string | null;
    description: string;
    qtyBefore: number;
    qtyAfter: number;
    change: number;
    applied: false;
  }>;
  /**
   * W-1722 (IF-2f): set only on route `credit_note` (an invoice with no order). DISPLAY rows for the credit memo's text, not
   * memo lines: the memo is an amount (`excess`). One row per stored line the edit cuts or removes. `qty` is the cut in the
   * stored line's own unit (pieces on a line stored with a box split, boxes on a boxed line stored without one);
   * `boxes` / `pieces` split that cut by `unitsPerBox` and are null for a line with no stored split. Empty on a price-only
   * or line-discount cut (excess still > 0).
   */
  reductionLines?: Array<{
    sourceLineId: string;
    productId: string | null;
    description: string;
    qty: number;
    boxes: number | null;
    pieces: number | null;
    unitsPerBox: number | null;
  }>;
  /**
   * IF-1S.4 PR 4a: set only for an invoice-led sale edit (the order-linked route). The dry run of the order edit is rolled
   * back, once per answer to a shipped cut. The figures and `route` above are the KEPT answer's (the preselected one);
   * `saleEdit.byAnswer` holds each answer's own result, and `route` is `in_place` for an answer only when it passes.
   */
  saleEdit?: InvoiceSaleEditPreview;
}

/** What happened to a shipped line the edit cuts or removes (the DTO's `shippedLines[].answer`). */
export const SHIPPED_LINE_ANSWER_VALUES = ["KEPT", "CAME_BACK"] as const;
export type ShippedLineAnswerValue = (typeof SHIPPED_LINE_ANSWER_VALUES)[number];

/** IF-1S.5: the body of `POST /invoices/:id/void-sale` (the API's `VoidSaleDto`). An `Idempotency-Key` header is optional. */
export interface VoidSaleRequest {
  reason?: string;
  shippedLines?: Array<{ orderItemId: string; answer: ShippedLineAnswerValue }>;
  /** W-2588: each confirmed payment becomes customer credit in the same save. */
  takeBack?: boolean;
  /** The invoice's updatedAt as shown; required with `takeBack`. */
  expectedUpdatedAt?: string;
}

/** W-2588: the void-sale answer is the invoice plus, with `takeBack`, the customer credit the save made. */
export interface VoidSaleTakeBackResult {
  takeBackCredit?: number;
}

/** One shipped line an invoice-led sale edit cuts or removes: a list, so a partial "some came back" is a later field. */
export interface ShippedCut {
  orderItemId: string;
  description: string;
  /** Pieces already out on the truck (the order line's delivered figure). */
  delivered: number;
  qtyBefore: number;
  qtyAfter: number;
  /**
   * W-2598: an old sale with no delivered count: `delivered` is the billed quantity ("Counted from the invoice."). The void's
   * `INVOICE_VOID_SALE_ANSWER_MISSING` lists such lines' ids under the same name.
   */
  countFromInvoice?: true;
}

/**
 * One answer's own result. `in_place` only when this answer passes; a refusal the save would give (for example
 * `ORDER_EDIT_WOULD_OVERPAY`) is `wouldRefuse` with `through_order` and null figures. A transient answer (a lock or busy
 * error, a save that landed in between) is `retryable` with no refusal: ask again, never show it as a refusal.
 */
export interface SaleEditAnswerPreview {
  route: InvoiceEditRoute;
  wouldRefuse: string | null;
  /** W-2581: what holds the money on an `ORDER_EDIT_WOULD_OVERPAY`, as the save's 409 says it (`EXCESS_HOLD_SENTENCES`). */
  heldBy?: ExcessHold;
  /** W-2581: the save's own reason beside its code (an `InvoiceEditBlockReason` on `INVOICE_EDIT_REFUSED`). */
  reason?: string;
  /** W-3151, `UNIT_TO_PIECES`: the pieces held, the pieces billed, the sale line. */
  delivered?: number;
  billed?: number;
  lineId?: string;
  /** W-2582: `ORDER_EDIT_BELOW_CREDIT`'s fields; `creditNoteId` is null when only a return took from the line. */
  by?: string;
  productName?: string;
  creditNoteId?: string | null;
  creditedTotal?: number;
  uncited?: boolean;
  retryable: boolean;
  notice?: string;
  statusAfter: string | null;
  totalAfter: number | null;
  subtotalAfter: number | null;
  taxAfter: number | null;
  /** taxAfter minus the invoice's tax now, rounded by the server (this answer's own). */
  taxDifference: number | null;
  balanceAfter: number | null;
  /** The sale's stock rows this answer writes, in pieces (+ back on the shelf, - out). */
  stock: Array<{ productId: string; pieces: number }>;
  /** W-1900: the excess of the payments the save would keep as customer credit; absent when none. */
  creditCreated?: number;
  /** W-2591: applied credit the save gives back, own credit a raise uses, and what a picked memo pays of what is due; absent when none. */
  creditReturned?: number;
  creditUsed?: number;
  memoUsed?: number;
  /** W-3599: in place of the three amounts above, for a person with a ready-made access: some credit moves. */
  creditMoved?: true;
  /** W-2592: the save puts the confirmed order back to Pending, to be confirmed again; absent when it doesn't. */
  orderBackToPending?: boolean;
}

export interface InvoiceSaleEditPreview {
  shippedCuts: ShippedCut[];
  /**
   * Both answers always present; identical when no shipped line is cut. W-2581: a request that sends `shippedLines` is priced
   * once with exactly those answers, and both entries hold that one result.
   */
  byAnswer: Record<ShippedLineAnswerValue, SaleEditAnswerPreview>;
}

// ─── Invoice revisions (IF-2b) ─────────────────────────────────────────────
//
// `GET /invoices/:id/revisions`: the invoice's `invoice.revised` audit rows, oldest first. The audit row IS the revision
// record (no model); `number` is derived from the order of the rows (1, 2, 3...), never stored.

/** One line as a revision saw it. */
export interface InvoiceRevisionLine {
  id: string;
  productId: string | null;
  /** The line's description, null when empty; the line's name when it has no product. */
  description: string | null;
  notes: string | null;
  qty: number;
  boxes: number | null;
  pieces: number | null;
  unitPrice: number;
  /** The line's own discount (money). */
  discount: number;
  subtotal: number;
}

/** The invoice's values on one side of a revision. Header fields are values, never a "changed" flag. */
export interface InvoiceRevisionFigures {
  lines: InvoiceRevisionLine[];
  discount: number;
  shippingFee: number;
  taxAmount: number;
  total: number;
  dueDate: string | null;
  /** Confirmed payments (the status basis); null when the writer did not read them. */
  paid: number | null;
  paymentTermsLabel: string | null;
  terms: string | null;
  referenceNumber: string | null;
  subject: string | null;
  notes: string | null;
}

export type InvoiceRevisionSource =
  /** An admin's in-place edit of an issued invoice (`auditInvoiceRevised`). */
  | "invoice-edit"
  /** An order edit restated the invoice (`auditRestatement`); also every row written before `source` existed. */
  | "order-edit"
  /** An admin's line edit of an issued invoice, corrected through the sale (`SaleRevision.auditExtra`). */
  | "sale-edit";

export interface InvoiceRevisionEntry {
  /** 1 for the oldest; derived from row order, never stored. */
  number: number;
  at: string;
  /** The user who saved the edit (null for a system writer). */
  byUserId: string | null;
  /** IF-2.13: the editor's name from one tenant-scoped read; null for a removed user or another tenant's id. */
  byName?: string | null;
  /** IF-2.13: true when the edit was made under a support session (the support user is never named). */
  bySupport?: boolean;
  /** The support user, when the edit was made under a support session. */
  impersonatedBy: string | null;
  source: InvoiceRevisionSource;
  /** The editor's optional reason (sale edit or in-place edit); null when none was given and for older rows. */
  reason: string | null;
  fromStatus: string | null;
  toStatus: string | null;
  totalBefore: number;
  totalAfter: number;
  /** False for a figure-free save (notes, dates and header only); `revisionCount` counts the true ones. */
  moneyEdit: boolean;
  /** Null on a row written before IF-2b by the order-edit writer (totals only). */
  before: InvoiceRevisionFigures | null;
  after: InvoiceRevisionFigures | null;
  /** W-3914: the customer's name and the invoice's addresses on the day of this save; absent on a row written before it. */
  billedTo?: {
    name: string | null;
    billTo: InvoiceAddressSnapshot | null;
    shipTo: InvoiceAddressSnapshot | null;
  };
}

/** W-2590: `GET /invoices/lowered-after-payment`, the admin's line for today. */
export interface LoweredAfterPayment {
  count: number;
  total: number;
  invoices: Array<{
    invoiceId: string;
    invoiceNumber: string;
    customerName: string | null;
    /** The business's day (YYYY-MM-DD) of the latest cut. */
    day: string;
    totalBefore: number;
    totalAfter: number;
    lowered: number;
    /** True when `totalBefore` is what had been paid, a total the invoice never had. */
    fromPaid: boolean;
    /** Paid back to the customer out of the credit these cuts made. */
    paidBack: number;
    reason: string | null;
    /** The editors, in the revision history's own terms. */
    by: Array<{ byName: string | null; byUserId: string | null; bySupport: boolean }>;
  }>;
}
