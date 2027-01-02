import type {
  ChangeInvoiceCustomerRequest,
  InvoiceAccountRow,
  InvoiceAddressSnapshot,
  InvoiceDisplayUnitView,
  InvoiceItemSystemKind,
  InvoiceRestated,
  InvoiceSettingsDto,
  InvoiceStatus,
  LineComponentView,
  OverrideStampView,
  PaymentListReceipt,
  PaidBackCredit,
  PaymentVoidClientReason,
  PaymentVoidImpact,
  PerBaseUnit,
  ReceiptGroupView,
  RestrictionAck,
  ToCollectState,
} from "@routeflow/types";
import { API_ERROR_CODES } from "@routeflow/types";
import type { CategoryTaxType, ProductLine, ProductTotalsPlace } from "@routeflow/pricing";
import type { InvoiceSendLock, InvoiceSendState } from "@/lib/invoice-send-state";
import {
  isAlreadyBilledRunError,
  isPostDeliveryOrderStatus,
  RUN_SEND_FAILED_PREFIX,
  RUN_UNFINALIZED_PREFIX,
  type DiscountTaxBaseValue,
} from "@routeflow/types";
import { useQuery, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type {
  AcceptLineTotal,
  ShippedLineAnswerValue,
  InvoiceEditAction,
  InvoiceEditBlocked,
  InvoiceEditFields,
  FulfillPath,
} from "@routeflow/types";
import { useEffect, useRef, useState } from "react";
import {
  createAttemptKeyHolder,
  invoiceCreateKeyCopy,
  isInvoiceCreateKeyReused,
  withAttemptKey,
} from "@routeflow/types/sale-attempt";
import { apiClient } from "../api-client";
import {
  isKeyOutcome,
  isSpentKey,
  postWithKey,
  targetKeys,
  useFormKeys,
  useSayLost,
} from "../create-key";
import { outcomeUnknown } from "../credit-note-error-copy";
import { isRecordPaymentLocalRefusal } from "@/lib/duplicate-payment-ref";
import { isDayClosedRefusal } from "../day-closed-copy";
import { isVoidReasonRequired } from "../void-reason-required";
import { isWrittenOffLocked } from "../written-off-locked";
import { isWriteOffReplay } from "../write-off-replay";
import { saleChangedMeanwhile } from "../sale-changed-meanwhile";
import { fetchPdfBlob } from "../fetch-pdf-blob";
import { isInvoiceStale, sameAsShown, type ShownInvoice } from "../invoice-stale";
import { priceAdjustmentFailure } from "../price-adjustment-failure";
import type { AnyPaymentMethod, SelectablePaymentMethod } from "../payment-methods";
import type {
  CreateInvoiceItem,
  CreatePartialInvoiceDto,
  CreateRecurringInvoiceDto,
  InvoiceKpiSummary,
  PaymentListParams,
  PaymentListResponse,
  PriceType,
  RecurringInvoice,
  SendInvoiceEmailResult,
  SetCheckStatusDto,
  InvoiceMovedFrom,
  MovedPrice,
  StandalonePaymentDto,
  UpdateInvoiceItem,
  VoidSaleRequest,
} from "@routeflow/types";
import type { LocalErrorToastOption } from "@/lib/local-error-toast";
import { isIssuedEditLocalRefusal } from "@/lib/issued-edit-local-refusal";
import { keptDraftInvoiceId } from "@/lib/kept-draft-invoice";
import { createSubmitKey, type SubmitKey } from "@/lib/invoice-draft-storage";
import { serverDidNotJudge } from "@/lib/refresh-no-answer";
import { sendWithPaymentKey, type PaymentKeyHolder } from "@/lib/payment-submit-key";
import type { HandOverSoldBy } from "@/lib/handover-stamp";
import { splitIdAck, type IdWithAck } from "@/lib/api/restriction-warning";
import { dropInvoiceNote } from "@/lib/held-invoice-note";
import { auditHistoryKey } from "./audit";

/**
 * B76: THE refresh for a mutation that changes an invoice's status or balance (a payment recorded, edited, deleted
 * or voided; a credit note or advance applied; a write-off; reopen / revert / unvoid; a send that sets SENT; a
 * price or total edit). The invoice keys alone left the order page's invoice badge (it reads `order.invoices`) on
 * the old status and balance until a reload, so `["orders"]` is refreshed with them. The `invoice.updated` socket
 * handler calls it too. A new invoice money mutation calls this (pinned by invoices.invalidate-orders.test.tsx).
 */
export function invalidateInvoiceMoney(qc: QueryClient, invoiceId?: string) {
  qc.invalidateQueries({ queryKey: ["invoices"] });
  if (invoiceId) {
    qc.invalidateQueries({ queryKey: ["invoices", invoiceId] });
    qc.invalidateQueries({ queryKey: auditHistoryKey("invoice", invoiceId) }); // W-1504 R16: History shows the write
  }
  qc.invalidateQueries({ queryKey: ["orders"] });
  qc.invalidateQueries({ queryKey: ["collections"] }); // W-1490: Follow up balances
  qc.invalidateQueries({ queryKey: ["finance-dashboard"] }); // W-2737: the Finance overview tiles
}

/** W-2740: a payment voided or bounced takes the credit it made with it; the invoice's "Give back" reads this list. */
const staleAdvances = (qc: QueryClient) =>
  qc.invalidateQueries({
    queryKey: ["customers"],
    predicate: (q) => q.queryKey.length === 3 && q.queryKey[2] === "advance-payments",
  });

// ─── Types ────────────────────────────────────────────────────────────────────

// The ONE union, derived from INVOICE_STATUS_VALUES in @routeflow/types (L-072): the API enum's client mirror,
// pinned set-equal to the Prisma enum by apps/api/src/common/enum-parity.spec.ts. Never hand-type it again.
export type { InvoiceStatus };

// `PriceType` re-exported from @routeflow/types (wave E / imp-10b R2: was
// declared identically here AND in `orders.ts` — collapsed to one import).
//
// X1 note on the payment DTO below: its `TMethod` stays generic
// (defaults to plain `string`) in `packages/types/api/finance.ts`, on
// purpose, so each app can plug in its own hand-curated "enterable" method
// union. Do NOT bind that parameter with a same-named local alias in this
// file (i.e. a re-declaration of the identifier as a narrowed alias) — the
// T1 sweep's "no local re-declaration in lib/api" guards (the shared-dto
// inventory spec and the shared-dto-rewrite codemod's `--check`) read this
// file's raw text and can't tell a narrowing alias apart from a forked
// duplicate. Bind the narrow union at each USE site instead — see
// `useRecordPaymentStandalone` below, which applies `<SelectablePaymentMethod>`
// where it types the mutation payload.
export type {
  CreateInvoiceItem,
  CreatePartialInvoiceDto,
  CreatePartialInvoiceItem,
  CreateRecurringInvoiceDto,
  PaymentListParams,
  PaymentListResponse,
  PriceType,
  RecurringInvoice,
  RecurringInvoiceItem,
  SendInvoiceEmailResult,
  SetCheckStatusDto,
  StandalonePaymentDto,
  UpdateInvoiceItem,
} from "@routeflow/types";

/** P5-12: lifecycle of a CHECK InvoicePayment. Always null/absent on non-check payments. */
export type CheckStatus = "RECORDED" | "DEPOSITED" | "CLEARED" | "BOUNCED";

/** Row 510: a STAFF read also carries the override stamp (and may carry the resolved name). */
export interface InvoiceItem extends Partial<OverrideStampView> {
  restrictionOverrideByName?: string | null;
  id: string;
  productId?: string;
  product?: { id: string; name: string; unit?: string; unitsPerBox?: number | null };
  description: string;
  /** #2169: the system line kind ("NSF_FEE" for the bounce-fee line), null for a normal line. */
  systemKind?: InvoiceItemSystemKind | null;
  qty: number;
  unitPrice: number;
  discount?: number;
  originalPrice?: number | null;
  priceType?: PriceType;
  /** Why staff changed the price. Staff reads only. */
  overrideReason?: string | null;
  taxRate?: number;
  subtotal?: number;
  /** Regulated category snapshot (set at invoice creation) — drives credit-note ledger reversal. */
  trackedCategoryId?: string | null;
  /** W-1485: the category heading this line prints under on a grouped invoice, snapshotted at line creation (null = "Other items"). */
  productCategoryLabel?: string | null;
  /** The levy this line billed (a Decimal arrives as a string); 0 for an exempt customer. CQ-03 names it. */
  categoryTaxAmount?: number | string | null;
  /** The category's tax type frozen on the line at sale time (B297). Null on a line billed before that migration. */
  categoryTaxType?: CategoryTaxType | null;
  categoryTaxRate?: number | string | null;
  categoryPriceIncludesTax?: boolean | null;
  /** The category row `GET /invoices/:id` includes: its name and type name the levy charge ("CRV deposit"). */
  trackedCategory?: {
    id: string;
    name: string;
    taxType?: string | null;
    invoiceTreatment?: string | null;
  } | null;
  /** Boxed split persisted server-side (unitsPerBox > 1 products). */
  boxes?: number | null;
  pieces?: number | null;
  /** Sale-time box-size snapshot. Recompute this line with THIS, never the live product. */
  unitsPerBox?: number | null;
  /** W-3985: billed in single pieces; the box size this line takes once its price changes (staff reads). */
  packAtNewPrice?: number | null;
  /** units_v1: the non-pack unit this line was sold by ("Case"); null/absent = the pack. When set,
   *  `boxes` counts THAT unit (not boxes) and `unitsPerBox` is the unit's pieces. */
  unitLabel?: string | null;
  /** BUY_N_GET_M snapshot: whole free selling units on this line (boxes for a
   *  boxed line). MUST be round-tripped by the edit form — the PATCH items path
   *  replaces every line, and dropping it re-prices the line to full. */
  promoFreeUnits?: number | null;
  /** W-3647: this bill's own discount in full, even while the line is too low for it (staff reads). */
  lineDiscount?: number | string | null;
  /** Per-line note carried from the order line (buyer-visible; prints on the PDF). */
  notes?: string | null;
  /** Provenance back to the source order line (null for manual/freeform lines). */
  orderItemId?: string | null;
  taxable?: boolean;
  total?: number;
  /**
   * Suggested retail price snapshotted at line-creation time (per PIECE, even
   * on a boxed line) — never re-read from the live product, so an issued
   * invoice's MSRP never changes. null/absent = render nothing.
   */
  msrp?: number | null;
  /** SA-827: frozen component pieces of a composed line (display only). */
  components?: LineComponentView[] | null;
  /** SA-827: how this line reads (pieces view or today's layout). */
  displayUnit?: InvoiceDisplayUnitView | null;
  /** SA-1029: price per base piece beside a pack line (display only); null = no per-piece cell. */
  perBaseUnit?: PerBaseUnit | null;
}

export interface InvoicePayment {
  id: string;
  amount: number;
  method: AnyPaymentMethod;
  status?: "DRAFT" | "PAID" | "VOID";
  reference?: string;
  notes?: string;
  paymentNumber?: string;
  paidAt?: string;
  createdAt: string;
  /** When the money landed in the bank. May be a future date (post-dated check). */
  settledAt?: string | null;
  /** P5-12 check lifecycle — only ever set when method = CHECK. */
  checkStatus?: CheckStatus | null;
  depositedAt?: string | null;
  clearedAt?: string | null;
  bouncedAt?: string | null;
  /** NSF fee billed to the customer when checkStatus = BOUNCED (0/absent = no fee). */
  nsfFeeAmount?: number | null;
  /** Payment image (receipt/slip/check photo). Grouped standalone rows share one image. */
  imageKey?: string | null;
  imageOriginalName?: string | null;
  imageMimeType?: string | null;
  /** W-769: an unconfirmed row that real money displaced (derived by the api, one predicate). */
  noLongerFits?: boolean;
  /** W-2128: a settled card request produced this row (api join, online-payment-kind.ts). */
  paidOnline?: boolean;
  /** W-1503 H-2/H-3: when a VOID row was voided (null on rows voided before H-2). */
  voidedAt?: string | null;
}

export interface Invoice extends Pick<
  InvoiceEditFields,
  | "issueSaleOffered"
  | "orderRevisionNumber"
  | "deliverLater"
  | "voidCancelsSale"
  | "goodsStillOut"
  | "addressesEditable"
> {
  id: string;
  invoiceNumber: string;
  /** W-3415: staff reads: what this invoice bills, when it was made for a bounced check or for credit paid out. */
  feeForPaymentId?: string | null;
  /** W-1913 PR-B: read-only; the invoice's order sits on a delivery stop (its move asks for a reason, admins only). */
  routed?: boolean;
  /** W-3625, on a written-off invoice: credit that still counts as paid but whose own payment was returned or voided. */
  goneCredit?: number;
  /** W-3625, on a written-off invoice: the part of its write-off that a profit report here counted as a loss, before tax. */
  bookedLoss?: number;
  /** W-1485: "category" = print headings over the stored line order; frozen at create, null on every older invoice. */
  lineGrouping?: string | null;
  /** SA-1026: STAFF reads only: "To collect" (a check not received yet), derived by the server. Never computed here. */
  toCollect?: ToCollectState;
  /** W-1949: list reads, staff only: the customer this invoice was last moved in from (shared type); absent/null = none. */
  movedFrom?: InvoiceMovedFrom | null;
  /** P-4: derived by the API; absent = never revised (no badge). */
  revisedAt?: string | null;
  /** P-4: > 0 only when overpaid; absent = nothing shown. */
  overpaidBy?: number | null;
  /** #2088: the tracked email state ("emailed, modified since" ...) and the pre-delivery lock; staff reads only. */
  sendState?: InvoiceSendState;
  /** W-3600: an email of it really went out (staff list read); the detail says it through `sendState`. */
  emailed?: boolean | null;
  sendLocked?: InvoiceSendLock | null;
  /** IF-2.13: the server's edit decision for the viewing staff user (never derived here), the switch, and the money-edit count. */
  editAction?: InvoiceEditAction | null;
  editBlocked?: InvoiceEditBlocked | null;
  issuedEditOn?: boolean;
  /** W-3138: the lines something was credited or returned on (staff only): never offered a family price. */
  creditedLineIds?: string[];
  /** W-4004: the lines whose discount ends where a new price or count would leave the invoice at 0.00 (staff only). */
  discountEnds?: string[];
  /** W-3621: after a customer change, each line's price before and this customer's own (staff only). */
  movedPrices?: MovedPrice[];
  /** IF-1S.5 PR 5b: the server's test for the "Void sale" menu item (never derived here). */
  voidSaleOffered?: boolean;
  /** W-2592: this person may change this draft's lines here before delivery; read only under `EDIT_ORDER`. */
  linesEditableBeforeDelivery?: boolean;
  /** W-2592: the order's edit revision, sent back with a line edit before delivery. */
  orderRevisionNumber?: number;
  revisionCount?: number;
  /** SA-1141 R7: the document's discount tax base, derived by the API; absent = LEGACY. Never computed from a client clock. */
  discountTaxBase?: DiscountTaxBaseValue;
  customerId: string;
  customer?: {
    id: string;
    businessName: string;
    contactName?: string;
    phone?: string;
    mobile?: string;
    email?: string;
    /** The customer's saved addresses, to pick from (staff only). */
    addresses?: Array<
      { id: string; label?: string | null; addressType?: string | null } & InvoiceAddressSnapshot
    >;
    /** The shared Walk-in customer (a counter sale); the invoice read selects it. */
    isWalkIn?: boolean;
    isTaxExempt?: boolean;
  };
  /** W-3703, staff only: billed to the address stored on it, else the customer's; shipped to a stored one, else null. */
  billTo?: InvoiceAddressSnapshot | null;
  shipTo?: InvoiceAddressSnapshot | null;
  status: InvoiceStatus;
  dueDate?: string;
  issueDate?: string;
  subtotal: number;
  taxAmount?: number;
  discount?: number;
  shippingFee?: number;
  tax?: number;
  total: number;
  notes?: string;
  internalNotes?: string;
  /** W-3530: the staff's private note; staff reads only (absent for a customer or driver). */
  staffNote?: string | null;
  referenceNumber?: string;
  subject?: string;
  terms?: string;
  /**
   * Structured "Net 30"-style label, distinct from `terms` (the long-form
   * Terms & Conditions text) — always agrees with `dueDate` on every invoice
   * this label was set on.
   */
  paymentTermsLabel?: string | null;
  /** Deposit schedule (Tier 1, deliberately minimal): percent of `total` due by
   *  `depositDueDate`. `depositAmount`/`depositOverdue` are server-computed at
   *  read time, never stored. */
  depositPercent?: number | null;
  depositDueDate?: string | null;
  depositAmount?: number | null;
  depositOverdue?: boolean;
  /** Tenant display preference (rides the payload so CUSTOMER viewers get it too). */
  hideOriginalPrice?: boolean;
  /** The business's "Show price per piece on invoices" switch: true = the Per piece column is off (owner ruling 2026-11-04). */
  hidePerPiece?: boolean;
  /** W-1367 PR-3: the business's "Show a summary by category" switch (off by default): the page prints the summary only when true. */
  showCategorySummary?: boolean;
  pdfUrl?: string;
  writeOffReason?: string;
  /** Null for a legacy write-off with no timestamp (the column is nullable and the detail endpoint returns it as is). */
  writtenOffAt?: string | null;
  orderId?: string;
  /** Shared by the invoices one order was split into; null on a single one. */
  invoiceGroupId?: string | null;
  /** Set on per-batch delivery invoices; null/absent on the order-level "pending mirror" draft. */
  deliveryBatchId?: string | null;
  /** Linked order summary (present on the detail endpoint) — used to gate the pending-mirror draft. */
  order?: {
    status: string;
    orderNumber?: string | null;
    fulfillPath?: FulfillPath | null;
    /** Row 342, STAFF reads only: where and by whom the order was handed over (absent for a buyer / older API). */
    registerKey?: string | null;
    handedOverBy?: string | null;
    /** the hand-over moment (the stamp line's time) */
    deliveredAt?: string | null;
    soldBy?: HandOverSoldBy | null;
    /** True for a counter (till) sale. Lets the invoice page leave out terms / due date on a sale paid at the till. */
    counterSale?: boolean | null;
  };
  /** W-3531: a person with an invoicing access may change this draft (his own). Only his answers carry it. */
  editableByMe?: boolean;
  /** The server's default PDF stage (detail endpoint): a shipment invoice is "final" before delivery. */
  pdfVariant?: InvoicePdfVariant;
  recurringInvoiceId?: string;
  items?: InvoiceItem[];
  payments?: InvoicePayment[];
  /** Server-computed balance due — 0 for PAID/VOID/WRITTEN_OFF regardless of payment records */
  balanceDue?: number;
  /** P-30: PENDING money on file (a post-dated check); shown BESIDE balanceDue, never subtracted. Staff reads only. */
  pendingAmount?: number;
  /** SA-1197: the server's account rows (open balance on the statement's basis); printed as given, never summed. */
  accountBlock?: InvoiceAccountRow[];
  /** W-3739: where those rows print; absent = under Balance Due. */
  accountPlace?: "due" | "top" | "bottom";
  /**
   * Server-computed (SA-770): an open (SENT/VIEWED/PARTIAL/OVERDUE) invoice that still owes AND whose due day
   * has ended in the tenant's zone. The one overdue rule, so a client never re-derives it from `status`.
   */
  isOverdue?: boolean;
  /** Server-computed CASH-ONLY amount paid (B421) — excludes CREDIT_NOTE/ADVANCE
   *  applications, which are surfaced separately below. */
  paidAmount?: number;
  /** Confirmed credit-note applications on this invoice (B421) — reduces
   *  balanceDue but is never cash the customer paid. 0/absent renders nothing. */
  creditApplied?: number;
  /** Confirmed advance-payment applications on this invoice (B421) — same
   *  balance-reducing, non-cash treatment as creditApplied. */
  advanceApplied?: number;
  /** Carrier shipment tracking (when goods ship via a carrier, not our own route). */
  shippingCarrier?: string | null;
  shippingTrackingNumber?: string | null;
  shippedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  sentAt?: string;
  paidAt?: string;
}

export interface InvoiceSummary {
  total: number;
  draft: number;
  sent: number;
  paid: number;
  overdue: number;
}

interface PaginatedResponse<T> {
  data: T[];
  meta: { total: number; page: number; limit: number; totalPages: number };
}

// ─── Queries ──────────────────────────────────────────────────────────────────

/** The cache key of the list read below, shared with callers that reset it. */
export const invoicesKey = (params?: unknown) => ["invoices", params] as const;

/**
 * W-3532: the invoice list, for the page and its CSVs. An older API answers 400 to `searchProducts`; ask once more
 * without it, so the search still works by number, customer and tracking.
 */
export async function getInvoiceList<P extends { searchProducts?: boolean }>(params?: P) {
  try {
    return await apiClient.get("/invoices", { params });
  } catch (err) {
    const status = (err as { response?: { status?: number } })?.response?.status;
    if (!params?.searchProducts || status !== 400) throw err;
    return apiClient.get("/invoices", { params: { ...params, searchProducts: undefined } });
  }
}

export function useInvoices(
  params?: {
    customerId?: string;
    status?: string;
    /**
     * Multi-status filter — sent instead of `status` (never both) to compose a
     * status SET, e.g. the "unpaid" statuses (SENT/VIEWED/PARTIAL/OVERDUE) the
     * due-soon chips apply when no single status tab is explicitly picked.
     * Mirrors the API's pre-existing `statuses` (`ListInvoicesDto`) IN-clause.
     */
    statuses?: string[];
    search?: string;
    /** W-3532: `search` also finds invoices by a product on one line; staff only, honoured by the server. */
    searchProducts?: boolean;
    dateFrom?: string;
    dateTo?: string;
    /** Due-date window (YYYY-MM-DD, inclusive) — the invoices-page due-soon chips. */
    dueFrom?: string;
    dueTo?: string;
    sortBy?: string;
    sortOrder?: "asc" | "desc";
    page?: number;
    limit?: number;
    /** When true, return ONLY invoices that have a tracking number (shipments list). */
    shipped?: boolean;
    /**
     * Derived-overdue filter: status in SENT/VIEWED/PARTIAL/OVERDUE AND dueDate
     * in the past — broader than `status: "OVERDUE"` alone (mirrors the API's
     * `ListInvoicesDto.isOverdue`).
     */
    isOverdue?: boolean;
    /** SA-1026: only invoices that read To collect (a check not received yet); staff only, honoured by the server. */
    toCollect?: boolean;
    /** W-1985: staff only: this collector's customers: "me", "unassigned" or a staff user id. */
    collector?: string;
    /** P-30: open invoices due from the tenant's today through today + N days (0 = due today). */
    dueWithinDays?: number;
  },
  options?: { refetchInterval?: number; enabled?: boolean },
) {
  return useQuery<PaginatedResponse<Invoice>>({
    queryKey: invoicesKey(params),
    queryFn: () => getInvoiceList(params).then((r) => r.data),
    ...options,
  });
}

/**
 * B12: the invoices page's six KPI tiles, computed server-side over the
 * tenant's whole OPEN set — replaces `useInvoices({ limit: 999 })` +
 * client-side reduce, which silently dropped whichever invoices page 1000+
 * would have held. `today` is the VIEWER's own calendar day (`YYYY-MM-DD`)
 * so the tiles agree with the due-soon chips (L-047 — never derived from the
 * server's clock).
 */
export function useInvoiceKpiSummary(today: string) {
  return useQuery<InvoiceKpiSummary>({
    queryKey: ["invoices", "kpi-summary", today],
    queryFn: () =>
      apiClient.get("/invoices/kpi-summary", { params: { today } }).then((r) => r.data),
    enabled: !!today,
  });
}

export const fetchInvoice = (id: string): Promise<Invoice> =>
  apiClient.get(`/invoices/${id}`).then((r) => r.data);

const invoiceQuery = (id: string) => ({
  queryKey: ["invoices", id],
  queryFn: () => fetchInvoice(id),
});

export function useInvoice(id: string) {
  return useQuery<Invoice>({
    ...invoiceQuery(id),
    enabled: !!id,
  });
}

export interface AllPayment {
  id: string;
  amount: number;
  method: AnyPaymentMethod;
  reference?: string;
  notes?: string;
  bankCharges?: number;
  paymentNumber?: string;
  status?: "DRAFT" | "PAID" | "VOID";
  paymentGroupId?: string;
  paidAt?: string;
  createdAt: string;
  /** When the money landed in the bank. May be a future date (post-dated check). */
  settledAt?: string | null;
  /** Payment image (receipt/slip/check photo). Grouped standalone rows share one image. */
  imageKey?: string | null;
  imageOriginalName?: string | null;
  imageMimeType?: string | null;
  invoice: {
    id: string;
    invoiceNumber: string;
    customerId: string;
    customer?: { id: string; businessName: string };
  };
  /** M1-03: LIST rows only. The check this row is one row of (server figures), null for any other payment. */
  receiptGroup?: PaymentListReceipt | null;
  /** M1-03: the ONE-payment read only. What this payment covered, built by the server. */
  receipt?: ReceiptGroupView;
}

export function useInvoicePayments(params?: PaymentListParams) {
  return useQuery<PaymentListResponse<AllPayment>>({
    queryKey: ["invoices", "payments", params],
    queryFn: () => apiClient.get("/invoices/payments", { params }).then((r) => r.data),
  });
}

// ─── Mutations ────────────────────────────────────────────────────────────────

export interface CreateInvoiceDto extends RestrictionAck {
  customerId: string;
  dueDate?: string;
  issueDate?: string;
  discount?: number;
  shippingFee?: number;
  items: CreateInvoiceItem[];
  notes?: string;
  terms?: string;
  referenceNumber?: string;
  subject?: string;
  /** Carrier shipment tracking recorded at creation time. */
  shippingCarrier?: string;
  shippingTrackingNumber?: string;
  /** If true, invoice transitions DRAFT → SENT immediately after creation. */
  send?: boolean;
  /**
   * Structured "Net 30"-style label — whichever term string drove `dueDate`
   * above. Distinct from `terms` (the long-form Terms & Conditions text).
   */
  paymentTermsLabel?: string;
  /** Deliberately minimal deposit schedule (Tier 1): percent of the total due
   *  by `depositDueDate`. The dollar amount is always derived server-side.
   *  C-3: absent = the server applies the default deposit; null = staff cleared it. */
  depositPercent?: number | null;
  depositDueDate?: string;
}

export function useCreateInvoice(submitKey?: SubmitKey) {
  const qc = useQueryClient();
  // IF-1a + W-2762: the Idempotency-Key stays until its invoice is known to be saved (or removed). The server stores a
  // key only with the invoice it saved, so a refused or changed request under the same key can never write a second one.
  const [own] = useState(() => createSubmitKey());
  const keys = submitKey ?? own;
  return useMutation<
    Invoice & { replayed?: boolean; changedSince?: boolean; replacedRemoved?: boolean },
    Error,
    CreateInvoiceDto
  >({
    // No answer / 5xx / already saved: the form says what it knows; the app-wide toast would contradict it.
    meta: {
      localErrorToast: (err: unknown) => serverDidNotJudge(err) || isInvoiceCreateKeyReused(err),
    },
    mutationFn: async function send(dto, _ctx, again = false): Promise<Invoice> {
      const key = keys.current();
      try {
        const res = await apiClient.post("/invoices", dto, {
          headers: { "Idempotency-Key": key },
        });
        keys.renew(key);
        // W-3296: set here, never by the server: the post after a 410 made a new invoice in place of the removed one.
        return again && !res.data.replayed ? { ...res.data, replacedRemoved: true } : res.data;
      } catch (err) {
        if (!invoiceCreateKeyCopy(err)) throw err;
        keys.renew(key); // 409: the person is told, and the next press saves
        // 410: the earlier invoice is gone, so nothing can be made twice; post once more instead of asking for a press
        if (again || isInvoiceCreateKeyReused(err)) throw err;
        return send(dto, _ctx, true);
      }
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["invoices"] }),
    // Row 466: a send that failed after the draft committed still created an invoice.
    onError: (err) => {
      if (keptDraftInvoiceId(err)) qc.invalidateQueries({ queryKey: ["invoices"] });
    },
  });
}

/**
 * Duplicate an invoice ON THE SERVER (POST /invoices/:id/duplicate). The server copies every line's
 * stored boxes / pieces / subtotal verbatim into a DRAFT and refuses an order-linked invoice and a unit
 * line. The web must never rebuild a line from `{ qty, unitPrice }` (B644): a stored qty is in BASE pieces
 * while a boxed line's unitPrice is per BOX, so that rebuild priced 6 boxes of 12 at $40 ($240) as
 * 72 x $40 = $2,880.
 */
export function useDuplicateInvoice() {
  const qc = useQueryClient();
  const onError = useSayLost("Copy not confirmed", "Duplicate");
  return useMutation<Invoice & { replayed?: boolean }, Error, IdWithAck>({
    meta: { localErrorToast: outcomeUnknown }, // onError says this one
    onError,
    mutationFn: (v) => {
      const { id, ack } = splitIdAck(v); // row 510: a duplicate is re-judged, so it can carry an ack
      return postWithKey(`/invoices/${id}/duplicate`, ack, targetKeys(`duplicate:${id}`));
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["invoices"] }),
  });
}

export function useUpdateInvoice({
  ownsLostSave = false,
  muted,
}: { ownsLostSave?: boolean; muted?: (err: unknown) => boolean } = {}) {
  const qc = useQueryClient();
  return useMutation<
    /** W-2591: a sale edit's answer also names the money it moved, as the order edit's does. */
    Invoice & {
      invoicesRestated?: InvoiceRestated[];
      creditMoved?: true;
      notice?: string;
      /** W-3415: the invoice made for what was added to one that bills paid-out credit. */
      goodsInvoice?: { id: string; invoiceNumber: string; total: number };
    },
    Error,
    { id: string } & Partial<Omit<CreateInvoiceDto, "items" | "dueDate">> & {
        /** null clears the due date of a sent sale. */
        dueDate?: string | null;
        items?: UpdateInvoiceItem[];
        /** H4: the invoice's `updatedAt` when the editor opened it; behind the server's it is 409 INVOICE_STALE. */
        expectedUpdatedAt?: string;
        /** W-2592: `orderRevisionNumber` as the editor opened it; behind the server's it is 409 ORDER_REVISION_STALE. */
        expectedOrderRevisionNumber?: number;
        /** IF-2.13: the server's own figures echoed from a 409 TOTAL_NOT_FROM_LINES, once the user agrees to save at them. */
        acceptLineTotal?: AcceptLineTotal;
        /** W-1721: why an issued invoice was changed (optional, kept on its revision row). */
        revisionReason?: string;
        /** IF-1S.4 PR 4b: on an invoice-led sale, what happened to each shipped line the edit cuts (the DTO's enum). */
        shippedLines?: Array<{ orderItemId: string; answer: ShippedLineAnswerValue }>;
      }
  >({
    meta: {
      // IF-2.13: the editor words these itself. W-2583: also a lost (uncoded) save, where it asked to.
      localErrorToast: ownsLostSave
        ? (err: unknown) =>
            isIssuedEditLocalRefusal(err) ||
            !(err as { response?: { data?: { code?: unknown } } }).response?.data?.code
        : muted
          ? (err: unknown) => isIssuedEditLocalRefusal(err) || muted(err)
          : isIssuedEditLocalRefusal,
    },
    mutationFn: ({ id, ...dto }) => apiClient.patch(`/invoices/${id}`, dto).then((r) => r.data),
    onSuccess: (_, { id }) => {
      invalidateInvoiceMoney(qc, id);
    },
  });
}

/**
 * W-1850: bill a DRAFT invoice to another customer. The dialog words every refusal itself (the 409 body carries
 * `reason`, `message` and `nextStep`), so the global error toast stays off.
 */
export function useChangeInvoiceCustomer() {
  const qc = useQueryClient();
  return useMutation<
    Invoice & { customerMoveId?: string | null; needsStop?: boolean },
    Error,
    { id: string } & ChangeInvoiceCustomerRequest
  >({
    meta: { localErrorToast: true },
    mutationFn: ({ id, ...dto }) =>
      apiClient.post(`/invoices/${id}/change-customer`, dto).then((r) => r.data),
    // W-3910: someone changed the sale meanwhile, or no answer came back (it may have moved): read it again, so the next
    // press sends what is on the screen.
    onError: (e, { id }) => {
      if (saleChangedMeanwhile(e) || !("response" in e && e.response))
        invalidateInvoiceMoney(qc, id);
    },
    onSuccess: (_, { id }) => {
      invalidateInvoiceMoney(qc, id);
      qc.invalidateQueries({ queryKey: ["customers"] });
      qc.invalidateQueries({ queryKey: ["orders"] }); // a New-sale move changes the order's customer too (W-1854)
    },
  });
}

/**
 * WP3: narrow post-issue correction of exactly `{ dueDate?, paymentTermsLabel?,
 * referenceNumber?, subject? }` — never items/discount/shipping/deposit, which
 * still require a credit note or a DRAFT edit. The server rejects VOID/
 * WRITTEN_OFF invoices; a dueDate change re-runs recomputeStatus (can flip
 * SENT↔OVERDUE) but never triggers the order back-sync.
 */
export interface UpdateInvoiceTermsDto {
  dueDate?: string;
  paymentTermsLabel?: string;
  referenceNumber?: string;
  subject?: string;
}

export function useUpdateInvoiceTerms() {
  const qc = useQueryClient();
  return useMutation<Invoice, Error, { id: string } & UpdateInvoiceTermsDto>({
    meta: { localErrorToast: true }, // its one caller words the error
    mutationFn: ({ id, ...dto }) =>
      apiClient.patch(`/invoices/${id}/terms`, dto).then((r) => r.data),
    // B76: a new due date can move the status (OVERDUE <-> SENT), and the order card shows both.
    onSuccess: (_, { id }) => invalidateInvoiceMoney(qc, id),
  });
}

/**
 * Record / update / clear the carrier shipment on any non-void invoice.
 * Empty strings clear the carrier + tracking number. Returns the updated invoice.
 */
export function useUpdateInvoiceShipment() {
  const qc = useQueryClient();
  return useMutation<
    Invoice,
    Error,
    { id: string; shippingCarrier?: string; shippingTrackingNumber?: string }
  >({
    mutationFn: ({ id, ...dto }) =>
      apiClient.patch(`/invoices/${id}/shipment`, dto).then((r) => r.data),
    onSuccess: (_, { id }) => {
      qc.invalidateQueries({ queryKey: ["invoices"] });
      qc.invalidateQueries({ queryKey: ["invoices", id] });
    },
  });
}

/** W-3530: the private note, on an invoice of any status. It moves no figure; `expected` is the note this person saw. */
export function useSaveInvoiceNote() {
  const qc = useQueryClient();
  return useMutation<
    { id: string; staffNote: string | null },
    Error,
    { id: string; note: string; expected: string | null }
  >({
    meta: { localErrorToast: true }, // the note's own box words every refusal
    mutationFn: ({ id, ...dto }) =>
      apiClient.patch(`/invoices/${id}/note`, dto).then((r) => r.data),
    onSuccess: (_, { id }) => {
      dropInvoiceNote(id);
      qc.invalidateQueries({ queryKey: ["invoices"] });
      qc.invalidateQueries({ queryKey: auditHistoryKey("invoice", id) });
    },
    onError: () => qc.invalidateQueries({ queryKey: ["invoices"] }), // someone else's note: the list shows it too
  });
}

/** W-3703: one of this invoice's two addresses, on any status. It moves no figure. */
export function useSaveInvoiceAddress() {
  const qc = useQueryClient();
  return useMutation<
    unknown,
    Error,
    { id: string } & Partial<Record<"billTo" | "shipTo", InvoiceAddressSnapshot | null>>
  >({
    networkMode: "always", // offline it fails at once, never a save later by itself
    meta: { localErrorToast: true }, // the address dialog words the error
    mutationFn: ({ id, ...dto }) => apiClient.patch(`/invoices/${id}/addresses`, dto),
    onSuccess: (_, { id }) => {
      qc.invalidateQueries({ queryKey: ["invoices"] });
      qc.invalidateQueries({ queryKey: auditHistoryKey("invoice", id) });
    },
  });
}

// W-3455: a send names the version the person was shown. INVOICE_STALE = nothing went out: the latest is read (the open
// page shows it), and the send repeats itself, once, only when nothing the person was shown has changed.
async function sendAsShown<T>(
  qc: QueryClient,
  shown: ShownInvoice,
  send: (expectedUpdatedAt?: string) => Promise<T>,
  again = false,
): Promise<T> {
  try {
    return await send(shown.updatedAt);
  } catch (err) {
    if (!isInvoiceStale(err)) throw err;
    const latest = await qc.fetchQuery({ ...invoiceQuery(shown.id), staleTime: 0 });
    if (again || !sameAsShown(shown, latest)) throw err;
    return sendAsShown(qc, latest, send, true);
  }
}

export function useSendInvoice(options?: LocalErrorToastOption) {
  const qc = useQueryClient();
  // W-3998 `keepCredit`: what is being paid with this send; the credit an Unvoid kept for the invoice pays only the rest
  return useMutation<Invoice, Error, ShownInvoice & { keepCredit?: number }>({
    meta: options?.localErrorToast ? { localErrorToast: options.localErrorToast } : undefined,
    mutationFn: ({ keepCredit, ...shown }) =>
      sendAsShown(qc, shown, (expectedUpdatedAt) =>
        apiClient
          .post(`/invoices/${shown.id}/send`, { expectedUpdatedAt, keepCredit })
          .then((r) => r.data),
      ),
    onSuccess: (_, { id }) => {
      invalidateInvoiceMoney(qc, id);
    },
  });
}

/** DRAFT (proforma, pre-delivery) vs FINAL (issued) invoice-PDF stage. */
export type InvoicePdfVariant = "draft" | "final";

/**
 * Default PDF stage when the operator hasn't forced one: FINAL once the invoice is
 * issued (status beyond DRAFT) or its order is delivered, else DRAFT (the pre-delivery
 * proforma). Hand-mirrored across `apps/api/src/invoices/invoice-pdf-variant.ts` and
 * `apps/mobile/lib/invoice-pdf-variant.ts` — keep the three in sync (pricing.ts-style
 * triple mirror). The operator can always override and print/download/email either.
 */
export function deriveInvoiceVariant(inv: {
  status: string;
  /** The server's own default stage (invoice detail): wins when present. A shipment invoice is FINAL
   *  before delivery, and only the server knows the tenant's fulfilment mode (F3). */
  pdfVariant?: InvoicePdfVariant | null;
  order?: { status?: string | null } | null;
}): InvoicePdfVariant {
  if (inv.pdfVariant === "draft" || inv.pdfVariant === "final") return inv.pdfVariant;
  if (inv.status !== "DRAFT") return "final";
  // SA-1101: REFUSED is post-delivery too (the $0 draft is final).
  if (isPostDeliveryOrderStatus(inv.order?.status)) return "final";
  return "draft";
}

export function useSendInvoiceEmail(options?: LocalErrorToastOption) {
  const qc = useQueryClient();
  return useMutation<
    SendInvoiceEmailResult,
    Error,
    { shown: ShownInvoice; variant?: InvoicePdfVariant; ccRemove?: string[] }
  >({
    meta: options?.localErrorToast ? { localErrorToast: options.localErrorToast } : undefined,
    // W-3745: no address goes along; the server reads the customer's saved one, so a page left open can't mail an old one.
    mutationFn: ({ shown, variant, ccRemove }) =>
      sendAsShown(qc, shown, (expectedUpdatedAt) =>
        apiClient
          .post(`/invoices/${shown.id}/send-email`, {
            variant,
            expectedUpdatedAt,
            // W-3664: the last email the person was shown, so the server can tell a repeat from a wanted second email
            shownLastSentAt: shown.sendState ? shown.sendState.lastSentAt : undefined,
            // IF-8b: the CC addresses staff dropped in the send dialog, for this one send
            ...(ccRemove?.length ? { ccRemove } : {}),
          })
          .then((r) => r.data),
      ),
    onSuccess: async (res, { shown }) => {
      invalidateInvoiceMoney(qc, shown.id);
      // W-3664: busy until the email they did not know of is read, so the next press is a wanted second one
      if (res.alreadyEmailed) await qc.prefetchQuery({ ...invoiceQuery(shown.id), staleTime: 0 });
    },
  });
}

export function useSendInvoiceReminder() {
  const qc = useQueryClient();
  return useMutation<SendInvoiceEmailResult, Error, { id: string }>({
    mutationFn: ({ id }) => apiClient.post(`/invoices/${id}/send-reminder`, {}).then((r) => r.data),
    // W-3600 / W-1493: the server records the email and a contact, so the invoice and Follow up re-read.
    onSuccess: (_, { id }) => invalidateInvoiceMoney(qc, id),
  });
}

/** `localErrorToast`: the invoice page words every void failure itself (one toast, B1664), so the app-wide one stays off. */
export function useVoidInvoice(options?: { localErrorToast?: boolean }) {
  const qc = useQueryClient();
  return useMutation<Invoice, Error, { id: string; reason?: string }>({
    meta: options?.localErrorToast ? { localErrorToast: true } : undefined,
    // W-1504 PR-8a: the reason rides along when typed; with none the call is the old bodyless one.
    mutationFn: ({ id, reason }) =>
      (reason
        ? apiClient.post(`/invoices/${id}/void`, { reason })
        : apiClient.post(`/invoices/${id}/void`)
      ).then((r) => r.data),
    onSuccess: (_, { id }) => {
      // Voiding releases OrderItem.invoicedQty, so the source order's
      // "Split into invoice…" button should reappear immediately.
      invalidateInvoiceMoney(qc, id);
    },
  });
}

/**
 * IF-1S.5 PR 5b: "Void sale" (POST /invoices/:id/void-sale): cancels the order and voids its one invoice in one step. The
 * server names the shipped lines it needs answered (409 INVOICE_VOID_SALE_ANSWER_MISSING), so the screen decides nothing.
 * One Idempotency-Key per attempt (reused while the body is unchanged or the outcome unknown); the page words the failure.
 */
export function useVoidSale() {
  const qc = useQueryClient();
  const [keys] = useState(createAttemptKeyHolder);
  return useMutation<Invoice, Error, VoidSaleRequest & { id: string }>({
    meta: { localErrorToast: true },
    mutationFn: (v) => {
      const { id, ...body } = v;
      return withAttemptKey(keys, v, (key) =>
        apiClient
          .post(`/invoices/${id}/void-sale`, body, { headers: { "Idempotency-Key": key } })
          .then((r) => r.data),
      );
    },
    onSuccess: (_, v) => {
      invalidateInvoiceMoney(qc, v.id);
      // the take-back and the wallet release change the customer's credit
      qc.invalidateQueries({ queryKey: ["customers"] });
      qc.invalidateQueries({ queryKey: ["credit-notes"] });
    },
  });
}

/**
 * W-2627: issue a saved invoice-first draft (POST /invoices/:id/issue-sale). No Idempotency-Key: the server finalizes by
 * the order's own sale key, so a repeat sells nothing twice. The page words every failure.
 */
export function useIssueSale() {
  const qc = useQueryClient();
  return useMutation<
    Invoice,
    Error,
    { id: string; expectedUpdatedAt: string; expectedOrderRevisionNumber: number } & RestrictionAck
  >({
    meta: { localErrorToast: true },
    mutationFn: ({ id, ...body }) =>
      apiClient.post(`/invoices/${id}/issue-sale`, body).then((r) => r.data),
    onSuccess: (_, v) => {
      invalidateInvoiceMoney(qc, v.id);
      qc.invalidateQueries({ queryKey: ["recurring-invoices"] }); // W-2609: a run's card message clears
    },
  });
}

export function useReopenInvoice() {
  const qc = useQueryClient();
  return useMutation<Invoice, Error, string>({
    mutationFn: (id) => apiClient.post(`/invoices/${id}/reopen`).then((r) => r.data),
    onSuccess: (_, id) => {
      invalidateInvoiceMoney(qc, id);
    },
  });
}

export function useApplyCreditNote() {
  const qc = useQueryClient();
  return useMutation<Invoice, Error, { creditNoteId: string; invoiceId: string; amount?: number }>({
    mutationFn: ({ creditNoteId, ...data }) =>
      postWithKey(
        `/credit-notes/${creditNoteId}/apply`,
        data,
        targetKeys(`memo-apply:${creditNoteId}`),
      ),
    onSuccess: (updated) => {
      invalidateInvoiceMoney(qc, updated.id);
      qc.invalidateQueries({ queryKey: ["credit-notes"] });
    },
  });
}

export function useApplyAdvanceToInvoice() {
  const qc = useQueryClient();
  // F7 (money discipline): the server's response carries an additive `appliedAmount` —
  // the amount it actually applied (min(wallet balance, invoice balance)) — so callers
  // report that instead of re-deriving it client-side.
  return useMutation<
    Invoice & { appliedAmount: number },
    Error,
    {
      customerId: string;
      advancePaymentId: string;
      invoiceId: string;
      amount?: number;
      /** W-1491 D11: the invoice balance the screen showed; the server refuses a changed balance. */
      seenBalance?: number;
    }
  >({
    mutationFn: ({ customerId, advancePaymentId, ...data }) =>
      apiClient
        .post(`/customers/${customerId}/advance-payments/${advancePaymentId}/apply`, data)
        .then((r) => r.data),
    // W-1946: the invoice page toasts every Apply advance failure itself (fixed copy): one toast, never two.
    meta: { localErrorToast: () => true },
    onSuccess: (updated, { customerId }) => {
      invalidateInvoiceMoney(qc, updated.id);
      qc.invalidateQueries({ queryKey: ["customers", customerId, "advance-payments"] });
    },
    // W-1491 D11: the balance the dialog showed is out of date: refetch the invoice, the next Apply sends the new one.
    onError: (e, { invoiceId, customerId }) => {
      const code = (e as { response?: { data?: { code?: string } } }).response?.data?.code;
      if (code === API_ERROR_CODES.ALLOCATION_BALANCE_CHANGED) {
        invalidateInvoiceMoney(qc, invoiceId);
        qc.invalidateQueries({ queryKey: ["customers", customerId, "advance-payments"] });
      }
    },
  });
}

export function useDeleteInvoice() {
  const qc = useQueryClient();
  return useMutation<{ id: string; message: string }, Error, string>({
    mutationFn: (id) => apiClient.delete(`/invoices/${id}`).then((r) => r.data),
    onSuccess: () => {
      // Same reason as void: releases OrderItem.invoicedQty so the order can
      // be re-split.
      invalidateInvoiceMoney(qc);
    },
  });
}

export function useWriteOffInvoice() {
  const qc = useQueryClient();
  return useMutation<Invoice, Error, { id: string; reason: string }>({
    mutationFn: ({ id, reason }) =>
      apiClient
        .post(`/invoices/${id}/write-off`, { reason })
        .then((r) => r.data)
        // SA-1050: 409 INVOICE_ALREADY_WRITTEN_OFF is a lost-reply replay: it IS written off, so read it back as done.
        .catch((err: unknown) => {
          if (!isWriteOffReplay(err)) throw err;
          return apiClient.get(`/invoices/${id}`).then((r) => r.data as Invoice);
        }),
    onSuccess: (_, { id }) => {
      invalidateInvoiceMoney(qc, id);
    },
  });
}

/** W-3625: takes a write-off back. A second press, or one another person already made, answers the invoice as it stands.
 *  `onError` words the refusal, also when its window was closed during the save; the app-wide message then stays off. */
export function useReinstateInvoice(onError?: (err: Error) => void) {
  const qc = useQueryClient();
  return useMutation<Invoice, Error, { id: string; reason: string }>({
    meta: { localErrorToast: !!onError },
    onError,
    mutationFn: ({ id, reason }) =>
      apiClient.post(`/invoices/${id}/reinstate`, { reason }).then((r) => r.data),
    onSuccess: (_, { id }) => invalidateInvoiceMoney(qc, id),
  });
}

export function useDownloadInvoicePdf() {
  // Two-step download. The /pdf endpoint returns { url } pointing at the
  // generated PDF — for local storage that URL is an absolute
  // https://api.../api/v1/uploads/... URL that STILL requires a JWT
  // (RF-075). The shared helper picks the right transport: same-origin →
  // auth'd client, external presigned → bare axios.
  return useMutation<
    { url: string; blob: Blob },
    Error,
    string | { id: string; variant?: InvoicePdfVariant }
  >({
    mutationFn: async (arg) => {
      const { id, variant } = typeof arg === "string" ? { id: arg, variant: undefined } : arg;
      const { url } = await apiClient
        .get<{ url: string }>(`/invoices/${id}/pdf`, { params: variant ? { variant } : undefined })
        .then((r) => r.data);
      const blob = await fetchPdfBlob(url, apiClient);
      return { url, blob };
    },
  });
}

export interface RecordInvoicePaymentDto {
  id: string;
  method: SelectablePaymentMethod;
  amount: number;
  paidAt?: string;
  /** Bank landing date. May be in the future; omit when unknown. */
  settledAt?: string | null;
  bankCharges?: number;
  status?: "DRAFT" | "PAID";
  reference?: string;
  /** W-1474 R4w: a CHECK's details (the server stores them only for CHECK). */
  checkNumber?: string;
  bankName?: string;
  checkDate?: string;
  notes?: string;
  /** SA-824: the dialog's Idempotency-Key holder (never sent in the body). */
  submitKey?: PaymentKeyHolder;
  /** Row 498: the staff "Record anyway" resend of a payment refused 409 DUPLICATE_PAYMENT_REF. */
  recordAnyway?: boolean;
}

export function useRecordInvoicePayment() {
  const qc = useQueryClient();
  // W-2858: the page's own toast only runs while it is open; once left, the global one says the refusal
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  return useMutation<Invoice & { createdPaymentId?: string }, Error, RecordInvoicePaymentDto>({
    mutationFn: ({ id, submitKey, ...data }) =>
      sendWithPaymentKey(submitKey, data, (config) =>
        apiClient.post(`/invoices/${id}/payments`, data, ...config).then((r) => r.data),
      ),
    // SA-750r3: the invoice page answers a closed-day refusal with its own fixed copy (dayClosedCopy): no second toast.
    // Row 498: and a duplicate-reference refusal with its own "Record anyway" toast.
    // W-2858: the page also says a 400's own sentence (paying more than is owed), W-3531: and a 403's, so one toast.
    meta: {
      localErrorToast: (err: unknown) =>
        open.current &&
        (isRecordPaymentLocalRefusal(err) ||
          [400, 403].includes((err as { response?: { status?: number } }).response?.status ?? 0)),
    },
    onSuccess: (_, { id }) => {
      invalidateInvoiceMoney(qc, id);
    },
  });
}

export interface UpdateInvoicePaymentDto {
  invoiceId: string;
  paymentId: string;
  /** W-3635: omit the method or the amount to keep the stored one. */
  method?: SelectablePaymentMethod;
  amount?: number;
  paidAt?: string;
  /** Omit to keep the stored bank date; send null to clear it. */
  settledAt?: string | null;
  bankCharges?: number;
  status?: "DRAFT" | "PAID" | "VOID";
  /** W-663: null clears the stored reference (an emptied field); omit to keep it. */
  reference?: string | null;
  /** W-663: null clears the stored notes. */
  notes?: string | null;
  /** W-718: the staff "Record anyway" resend of an edit refused 409 DUPLICATE_PAYMENT_REF. */
  recordAnyway?: boolean;
}

export function useUpdateInvoicePayment() {
  const qc = useQueryClient();
  return useMutation<Invoice, Error, UpdateInvoicePaymentDto>({
    mutationFn: ({ invoiceId, paymentId, ...data }) =>
      apiClient.patch(`/invoices/${invoiceId}/payments/${paymentId}`, data).then((r) => r.data),
    // W-1933: the invoice page toasts EVERY failure of this PATCH itself (the edit save and the row Void, in fixed copy), so the
    // app-wide toast stays off for all of them: one toast, never two.
    meta: { localErrorToast: () => true },
    onSuccess: (updated, { paymentId }) => {
      invalidateInvoiceMoney(qc, updated.id);
      staleAdvances(qc);
      qc.invalidateQueries({ queryKey: auditHistoryKey("payment", paymentId) }); // W-1504 PR1: History shows the write
    },
  });
}

export function useDeleteInvoicePayment() {
  const qc = useQueryClient();
  return useMutation<
    Invoice & { paidBack?: PaidBackCredit },
    Error,
    { invoiceId: string; paymentId: string; reason?: PaymentVoidClientReason }
  >({
    mutationFn: ({ invoiceId, paymentId, reason }) => {
      const url = `/invoices/${invoiceId}/payments/${paymentId}`;
      // W-1503 K2w: the body is sent only with the staff's answer on a payment whose receipt kept credit.
      return (reason ? apiClient.delete(url, { data: { reason } }) : apiClient.delete(url)).then(
        (r) => r.data,
      );
    },
    // R-1311: the invoice page renders every refusal of a staff void itself (one toast).
    meta: { localErrorToast: true },
    // W-1503 K2w: the credit changed after the dialog read it: read again, so the dialog shows the reason choice.
    onError: (err, { invoiceId, paymentId }) => {
      if (isVoidReasonRequired(err))
        qc.invalidateQueries({
          queryKey: ["invoices", invoiceId, "payments", paymentId, "void-impact"],
        });
    },
    onSuccess: (updated) => {
      invalidateInvoiceMoney(qc, updated.id);
      staleAdvances(qc);
    },
  });
}

/**
 * Attach an image (receipt/slip/check photo) to a payment. Grouped standalone
 * payments anchor on the group id server-side, so uploading against any
 * allocation row's paymentId makes the image visible from all of them.
 */
export function useUploadPaymentImage(options?: LocalErrorToastOption) {
  const qc = useQueryClient();
  return useMutation<{ url: string }, Error, { paymentId: string; file: File }>({
    meta: options?.localErrorToast ? { localErrorToast: options.localErrorToast } : undefined,
    mutationFn: ({ paymentId, file }) => {
      const form = new FormData();
      form.append("file", file);
      return apiClient
        .post(`/invoices/payments/${paymentId}/image`, form, {
          headers: { "Content-Type": "multipart/form-data" },
        })
        .then((r) => r.data);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["invoices"] });
      qc.invalidateQueries({ queryKey: ["invoices", "payments"] });
    },
  });
}

export function useDeletePaymentImage() {
  const qc = useQueryClient();
  return useMutation<{ success: boolean }, Error, string>({
    mutationFn: (paymentId) =>
      apiClient.delete(`/invoices/payments/${paymentId}/image`).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["invoices"] });
      qc.invalidateQueries({ queryKey: ["invoices", "payments"] });
    },
  });
}

export function useGetPaymentImageUrl() {
  return useMutation<{ url: string }, Error, string>({
    mutationFn: (paymentId) =>
      apiClient.get(`/invoices/payments/${paymentId}/image`).then((r) => r.data),
  });
}

export function useRecordPaymentStandalone() {
  const qc = useQueryClient();
  return useMutation<
    { payments: AllPayment[]; paymentGroupId: string; excess: number },
    Error,
    // X1: bind TMethod to web's enterable subset at the use site (not via a
    // local re-declaration — see the comment above `StandalonePaymentDto`'s
    // re-export).
    // SA-824: + the dialog's Idempotency-Key holder (never sent in the body).
    StandalonePaymentDto<SelectablePaymentMethod> & { submitKey?: PaymentKeyHolder }
  >({
    mutationFn: ({ submitKey, ...dto }) =>
      sendWithPaymentKey(
        submitKey,
        {
          amount: dto.totalAmount,
          method: dto.method,
          allocations: dto.allocations,
          status: dto.status,
          bankCharges: dto.bankCharges,
          settledAt: dto.settledAt,
        },
        (config) => apiClient.post("/invoices/payments/record", dto, ...config).then((r) => r.data),
      ),
    // Rows 348 / 353: every caller (finance Payments, the customer Record Payment modal) renders EVERY failure in its own
    // toast ("Failed to record payment" + the fixed reason), so the global one stays quiet for all of them: ONCE.
    meta: { localErrorToast: true },
    onSuccess: (_, { customerId, allocations }) => {
      invalidateInvoiceMoney(qc);
      qc.invalidateQueries({ queryKey: ["invoices", "payments"] });
      qc.invalidateQueries({ queryKey: ["customers", customerId] }); // W-2858: the credit kept
      for (const { invoiceId } of allocations ?? [])
        qc.invalidateQueries({ queryKey: auditHistoryKey("invoice", invoiceId) });
    },
  });
}

/** W-1899: what a staff void of this payment would undo, and whether it needs a reason (read when the dialog opens). */
export function usePaymentVoidImpact(invoiceId: string, paymentId: string | undefined) {
  return useQuery<PaymentVoidImpact>({
    queryKey: ["invoices", invoiceId, "payments", paymentId, "void-impact"],
    queryFn: () =>
      apiClient.get(`/invoices/${invoiceId}/payments/${paymentId}/void-impact`).then((r) => r.data),
    enabled: !!invoiceId && !!paymentId,
    staleTime: 0,
    gcTime: 0, // never reuse an old answer: a reopened dialog reads again
    retry: false, // a failed read shows its Try again at once
  });
}

export function useVoidPayment() {
  const qc = useQueryClient();
  return useMutation<
    { success: boolean },
    Error,
    {
      invoiceId: string;
      paymentId: string;
      ackWriteOffGrow?: boolean;
      reason?: PaymentVoidClientReason;
    }
  >({
    mutationFn: ({ invoiceId, paymentId, ackWriteOffGrow, reason }) => {
      const url = `/invoices/${invoiceId}/payments/${paymentId}/void`;
      // W-1797: the body is sent only with the staff confirm that the amount joins a written-off invoice's write-off.
      // W-1503 K2w: and with the staff's reason, when the payment's receipt kept credit.
      const body = {
        ...(ackWriteOffGrow ? { ackWriteOffGrow: true } : {}),
        ...(reason ? { reason } : {}),
      };
      return (Object.keys(body).length ? apiClient.patch(url, body) : apiClient.patch(url)).then(
        (r) => r.data,
      );
    },
    // Row 348 and W-1797: both void surfaces toast a closed-day or written-off refusal themselves; the global toast stays quiet for it.
    meta: { localErrorToast: (e: unknown) => isDayClosedRefusal(e) || isWrittenOffLocked(e) },
    // W-1797: a refusal for a written-off invoice means the cached status is stale: refresh it so a retry does not repeat.
    onError: (err, { invoiceId }) => {
      if (isWrittenOffLocked(err)) invalidateInvoiceMoney(qc, invoiceId);
    },
    onSuccess: (_, { invoiceId, paymentId }) => {
      invalidateInvoiceMoney(qc, invoiceId);
      qc.invalidateQueries({ queryKey: ["invoices", "payments"] });
      qc.invalidateQueries({ queryKey: auditHistoryKey("payment", paymentId) }); // W-1504 PR1: History shows the write
    },
  });
}

/**
 * P5-12: advance a CHECK payment through Recorded→Deposited→Cleared→Bounced.
 * BOUNCED re-opens the invoice balance server-side, so this invalidates the
 * invoice list, the invoice detail (badge/balance), and the payments list.
 */
export function useSetCheckStatus() {
  const qc = useQueryClient();
  return useMutation<
    {
      success: boolean;
      checkStatus: CheckStatus;
      check?: { paidBack?: PaidBackCredit };
      /** The returned-check fee's own invoice, when it has one. */
      feeInvoice?: { id: string; invoiceNumber: string };
    },
    Error,
    SetCheckStatusDto
  >({
    mutationFn: ({ invoiceId, paymentId, ...data }) =>
      apiClient
        .patch(`/invoices/${invoiceId}/payments/${paymentId}/check-status`, data)
        .then((r) => r.data),
    meta: { localErrorToast: (e: unknown) => isDayClosedRefusal(e) || isWrittenOffLocked(e) },
    // W-1797: a refusal for a written-off invoice means the cached status is stale: refresh it so a retry does not repeat.
    onError: (err, { invoiceId }) => {
      if (isWrittenOffLocked(err)) invalidateInvoiceMoney(qc, invoiceId);
    },
    onSuccess: (_, { invoiceId, paymentId }) => {
      invalidateInvoiceMoney(qc, invoiceId);
      staleAdvances(qc);
      qc.invalidateQueries({ queryKey: ["invoices", "payments"] });
      qc.invalidateQueries({ queryKey: auditHistoryKey("payment", paymentId) }); // W-1504 PR1: History shows the write
    },
  });
}

export function useExportPayments() {
  return useMutation<void, Error, PaymentListParams>({
    meta: { localErrorToast: true }, // the page says it
    mutationFn: async (params) => {
      const response = await apiClient.get("/invoices/payments/export", {
        params,
        responseType: "blob",
      });
      const url = window.URL.createObjectURL(new Blob([response.data]));
      const link = document.createElement("a");
      link.href = url;
      link.setAttribute("download", `payments-${new Date().toISOString().split("T")[0]}.csv`);
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);
    },
  });
}

export function usePaymentDetail(id: string) {
  return useQuery<AllPayment>({
    queryKey: ["invoices", "payments", id],
    queryFn: () => apiClient.get(`/invoices/payments/${id}`).then((r) => r.data),
    enabled: !!id,
  });
}

// ─── Recurring invoices ───────────────────────────────────────────────────────

// REG-B106 / B1251: the "already billed" prefixes are declared once in @routeflow/types (a re-run would bill twice).
export { RUN_SEND_FAILED_PREFIX, RUN_UNFINALIZED_PREFIX };

/** True when a FAILED cycle produced no invoice, so "Run Now" is a safe retry. */
export function isRetryableRunFailure(lastError?: string | null): boolean {
  return !!lastError && !isAlreadyBilledRunError(lastError);
}

export function useRecurringInvoices(customerId?: string) {
  return useQuery<RecurringInvoice[]>({
    queryKey: ["recurring-invoices", customerId],
    queryFn: () =>
      apiClient
        .get("/recurring-invoices", { params: customerId ? { customerId } : {} })
        .then((r) => r.data),
  });
}

export function useRecurringInvoice(id: string) {
  return useQuery<RecurringInvoice>({
    queryKey: ["recurring-invoices", id],
    queryFn: () => apiClient.get(`/recurring-invoices/${id}`).then((r) => r.data),
    enabled: !!id,
  });
}

export function useCreateRecurringInvoice() {
  const qc = useQueryClient();
  const keys = useFormKeys("recurring");
  return useMutation<RecurringInvoice & { replayed?: boolean }, Error, CreateRecurringInvoiceDto>({
    meta: { localErrorToast: isKeyOutcome },
    mutationFn: (dto) => postWithKey("/recurring-invoices", dto, keys(dto.customerId)),
    onError: useSayLost("Failed to create template", "Create template", true),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["recurring-invoices"] }),
  });
}

export function useUpdateRecurringInvoice() {
  const qc = useQueryClient();
  return useMutation<RecurringInvoice, Error, { id: string } & Partial<CreateRecurringInvoiceDto>>({
    mutationFn: ({ id, ...dto }) =>
      apiClient.patch(`/recurring-invoices/${id}`, dto).then((r) => r.data),
    onSuccess: (_, { id }) => {
      qc.invalidateQueries({ queryKey: ["recurring-invoices"] });
      qc.invalidateQueries({ queryKey: ["recurring-invoices", id] });
    },
  });
}

export function useDeactivateRecurringInvoice() {
  const qc = useQueryClient();
  return useMutation<RecurringInvoice, Error, string>({
    mutationFn: (id) => apiClient.delete(`/recurring-invoices/${id}`).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["recurring-invoices"] }),
  });
}

/**
 * Resume a paused template via the dedicated `POST /:id/activate` endpoint. The
 * old approach (`useUpdateRecurringInvoice` with `{ isActive: true }`) never
 * persisted — the PATCH was unvalidated before `UpdateRecurringInvoiceDto`
 * (F13/B92); it now validates and whitelists, and `isActive` is deliberately
 * absent from that DTO, so a `{ isActive: true }` PATCH is a 400 — the activate
 * endpoint stays the resume path.
 */
export function useActivateRecurringInvoice() {
  const qc = useQueryClient();
  return useMutation<RecurringInvoice, Error, string>({
    mutationFn: (id) => apiClient.post(`/recurring-invoices/${id}/activate`).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["recurring-invoices"] }),
  });
}

/**
 * Run a template now. Send `nextRunAt`, the date the person saw (W-2594): the server bills only that period and
 * answers 409 RECURRING_PERIOD_CHANGED, with the current date, when it is no longer the one due. An empty body means a
 * sale whose order was saved and whose invoice wasn't made (or, for a press with no date, a lost claim). Typed nullable
 * so callers must branch; axios yields `""` for that empty body, so guard on `inv?.id`, not `inv != null`.
 */
export function useRunRecurringInvoice() {
  const qc = useQueryClient();
  return useMutation<Invoice | null, Error, IdWithAck | { id: string; nextRunAt: string }>({
    mutationFn: (v) => {
      // the body: the period the clicker saw (W-2594) and, on a resubmit, the ack (row 510 Q2)
      const { id, ack: body } = splitIdAck(v);
      return (
        body
          ? apiClient.post(`/recurring-invoices/${id}/run`, body)
          : apiClient.post(`/recurring-invoices/${id}/run`)
      ).then((r) => r.data);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["invoices"] });
      qc.invalidateQueries({ queryKey: ["recurring-invoices"] });
    },
    // W-2594: a refused press (the period moved on) leaves the list stale
    onError: () => qc.invalidateQueries({ queryKey: ["recurring-invoices"] }),
  });
}

/** `localErrorToast`: the new-sale Undo words its own refusal (with an Open invoice action), so the app-wide toast stays off. */
export function useRevertInvoiceToDraft(options?: { localErrorToast?: boolean }) {
  const qc = useQueryClient();
  return useMutation<any, Error, string>({
    meta: options?.localErrorToast ? { localErrorToast: true } : undefined,
    mutationFn: (id) => apiClient.post(`/invoices/${id}/revert-to-draft`).then((r) => r.data),
    onSuccess: (_, id) => {
      invalidateInvoiceMoney(qc, id);
    },
  });
}

/** `withOrder` (W-3626): its order is cancelled, so the two come back together. */
type UnvoidVars = Exclude<IdWithAck, string> & { reason?: string; withOrder?: boolean };
export function useUnvoidInvoice() {
  const qc = useQueryClient();
  return useMutation<any, Error, string | UnvoidVars>({
    // SA-814: the invoice page toasts every unvoid refusal itself (copy from the body's `reason`): no second, global one.
    meta: { localErrorToast: true },
    mutationFn: (v) => {
      // W-1504 PR-8a: `reason` is the staff member's words for the audit row; it is not part of the ack.
      const { reason, withOrder, ...target } = (
        typeof v === "string" ? { id: v } : v
      ) as UnvoidVars;
      const { id, ack } = splitIdAck(target); // row 460: an unvoid re-sells the whole invoice, so it can carry an ack
      const body = ack || reason ? { ...ack, ...(reason ? { reason } : {}) } : undefined;
      const url = `/invoices/${id}/${withOrder ? "restore-sale" : "unvoid"}`;
      return (body ? apiClient.post(url, body) : apiClient.post(url)).then((r) => r.data);
    },
    onSuccess: (_, v) => {
      invalidateInvoiceMoney(qc, splitIdAck(v).id);
    },
  });
}

// ─── Generate Invoice from Order ──────────────────────────────────────────────

export function useCreateInvoiceFromOrder(options?: LocalErrorToastOption) {
  const qc = useQueryClient();
  // W4: a mixed regulated order returns >1 sibling invoice, so this is Invoice[].
  return useMutation<Invoice[], Error, string>({
    meta: options?.localErrorToast ? { localErrorToast: options.localErrorToast } : undefined,
    mutationFn: (orderId) => apiClient.post(`/invoices/from-order/${orderId}`).then((r) => r.data),
    onSuccess: (_d, orderId) => {
      qc.invalidateQueries({ queryKey: ["invoices"] });
      qc.invalidateQueries({ queryKey: ["orders"] });
      qc.invalidateQueries({ queryKey: ["orders", orderId] });
    },
  });
}

// ─── Split / partial invoice from order ───────────────────────────────────────

/**
 * Create one of N partial invoices from an order. Operator picks which order items
 * (and how many of each) to bill on this invoice + a due date. Each call increments
 * OrderItem.invoicedQty server-side so the order can't be over-invoiced.
 */
export const splitKey = (orderId: string) => `split:${orderId}`;
export function useCreatePartialInvoiceFromOrder(options?: LocalErrorToastOption) {
  const qc = useQueryClient();
  const sayLost = useSayLost("Invoice not confirmed", "Create invoice", true);
  return useMutation<
    Omit<Invoice, "status"> & {
      status?: Invoice["status"];
      replayed?: boolean;
      changedSince?: boolean;
    },
    Error,
    CreatePartialInvoiceDto
  >({
    meta: options?.localErrorToast ? { localErrorToast: options.localErrorToast } : undefined,
    mutationFn: async ({ orderId, ...dto }) => {
      const saved = await postWithKey<Invoice & { replayed?: boolean }>(
        `/invoices/from-order/${orderId}/partial`,
        dto,
        targetKeys(splitKey(orderId)),
      );
      if (!saved.replayed) return saved;
      // W-3715: a repeat's own status can be old. It is saved either way, so a failed read only leaves the status out.
      const now = await apiClient.get(`/invoices/${saved.id}`).catch(() => null);
      return { ...saved, status: now?.data.status };
    },
    onSuccess: (_, { orderId }) => {
      qc.invalidateQueries({ queryKey: ["invoices"] });
      qc.invalidateQueries({ queryKey: ["orders"] });
      qc.invalidateQueries({ queryKey: ["orders", orderId] });
    },
    // Row 466: a send that failed after the partial invoice committed still created it.
    onError: (err, { orderId }) => {
      sayLost(err);
      if (keptDraftInvoiceId(err) || isSpentKey(err)) {
        qc.invalidateQueries({ queryKey: ["invoices"] });
        qc.invalidateQueries({ queryKey: ["orders", orderId] });
      }
    },
  });
}

// ─── Price Adjustment ─────────────────────────────────────────────────────────

export interface PriceAdjustmentItem {
  itemId: string;
  newUnitPrice: number;
}

export interface PriceAdjustmentDto {
  items: PriceAdjustmentItem[];
  scope: "SINGLE" | "ALL_CUSTOMER_SINCE";
  sinceDate?: string;
  /** W-3095, bulk only: the listed invoices to leave as they are. */
  leaveOutInvoiceIds?: string[];
}

// ─── Invoice Settings ──────────────────────────────────────────────────────

/** W-1486: the DTO lives in @routeflow/types (packages/types/api/invoice-template.ts) beside the template list. */
export type InvoiceSettings = InvoiceSettingsDto;

/** W-2799: PATCH also takes one "Total by product" place to turn on or off. */
export type InvoiceSettingsUpdate = Partial<InvoiceSettings> & {
  productTotalsOn?: ProductTotalsPlace;
  productTotalsOff?: ProductTotalsPlace;
  /** W-2719: lines with the products to add, and names of products to take off. */
  productLinesOn?: ProductLine[];
  productLinesOff?: string[];
};

export function useInvoiceSettings() {
  return useQuery<InvoiceSettings>({
    queryKey: ["invoice-settings"],
    queryFn: () => apiClient.get("/settings/invoice").then((r) => r.data),
  });
}

export function useUpdateInvoiceSettings(meta?: { localErrorToast: (err: unknown) => boolean }) {
  const qc = useQueryClient();
  return useMutation<InvoiceSettings, Error, InvoiceSettingsUpdate, ProductLine[] | undefined>({
    meta,
    // W-2719: what is saved just before an add, so that its Undo leaves what somebody else had added
    onMutate: async ({ productLinesOn }) =>
      productLinesOn && (await apiClient.get("/settings/invoice")).data.productLines,
    mutationFn: (dto) => apiClient.patch("/settings/invoice", dto).then((r) => r.data),
    onSuccess: (saved) => {
      qc.setQueryData(["invoice-settings"], saved); // the saved values show even if the re-read below fails
      // W-2719: GET /settings folds in invoice settings too, and the screens read it there
      void qc.invalidateQueries({ queryKey: ["settings"] });
      return qc.invalidateQueries({ queryKey: ["invoice-settings"] });
    },
  });
}

export function useAdjustInvoicePrices() {
  const qc = useQueryClient();
  return useMutation<Invoice, Error, { id: string } & PriceAdjustmentDto>({
    // B1058: the Adjust Prices panel renders the PARTIAL / OVERPAYS refusals itself (fixed copy), so the
    // app-wide toast skips exactly those two and still handles every other failure.
    meta: { localErrorToast: (err: unknown) => priceAdjustmentFailure(err) !== null },
    mutationFn: ({ id, ...dto }) =>
      apiClient.post(`/invoices/${id}/price-adjustment`, dto).then((r) => r.data),
    onSuccess: (updated) => {
      invalidateInvoiceMoney(qc, updated.id);
    },
    // A PARTIAL run committed invoices before it stopped: the cached invoice and the lists are stale.
    onError: (err, { id }) => {
      if (priceAdjustmentFailure(err)?.committed) invalidateInvoiceMoney(qc, id);
    },
  });
}
