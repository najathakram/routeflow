// ─── Orders (wave E / imp-10b) ──────────────────────────────────────────────
//
// Names identical or near-identical between apps/web/lib/api/orders.ts and
// apps/mobile/lib/api/orders.ts, per the DTO-duplication sweep. Near-identical
// resolution: field order/comments only — comment kept from the richer side.

import type { OrderReviewFlagKindValue, ToCollectState } from "./enums";

export interface ActiveOrderSummary {
  id: string;
  orderNumber: string | null;
  status: "DRAFT" | "PENDING";
  itemCount: number;
  total: number;
  createdAt: string;
  /** The day it is wanted, for the merge question (W-3578). */
  requestedDeliveryDate?: string | null;
  /** What a merge may change, for its question (W-3487). `lines`: those a new quantity of the product joins. */
  shippingFee?: number;
  urgent?: boolean;
  lines?: Array<{
    productId: string;
    qty: number;
    unitPrice: number;
    unitsPerBox: number | null;
    freeUnits?: number;
  }>;
}

export interface CancelImpact {
  orderId: string;
  orderNumber: string;
  alreadyCancelled: boolean;
  invoicesToVoid: Array<{ id: string; invoiceNumber: string; status: string; total: number }>;
  creditsToRestore: Array<{ creditNoteId: string; creditNoteNumber: string; amount: number }>;
  advanceToRestore: number;
  blockingPayments: Array<{ invoiceNumber: string; amount: number }>;
  /** B56: units already delivered on this order — > 0 refuses the cancel. */
  deliveredUnits: number;
  /** B692: delivered / partly delivered with no quantity recorded (legacy rows) — refuses the cancel (409 ORDER_DELIVERY_QUANTITIES_MISSING). */
  deliveryQuantitiesMissing?: boolean;
  /** W-1797: the order has a WRITTEN_OFF invoice (first by id), so the cancel is refused. Absent on an older server. */
  writtenOff?: { invoiceNumber: string; message: string };
  canCancel: boolean;
}

/**
 * B1116: STAFF-ONLY field on the order detail read (`GET /orders/:id`) — never present on a buyer,
 * customer or driver read. `flagged` is the derived "this order's invoices no longer match its lines"
 * truth (the same predicate that makes Mark Delivered / Generate Invoice answer 409
 * ORDER_INVOICES_NEED_REVIEW); it is always the live state, so it clears itself once staff fix the
 * invoices. `flaggedAtStop` is decoration only (never changes `flagged`): present when a driver's stop
 * completion left the audit row that names who and when.
 */
export interface OrderInvoicesNeedReview {
  flagged: boolean;
  /** Why the office is being asked to look — present when `flagged`. */
  reason?: string;
  /**
   * B1659: what kind of flag this is, so a client branches on it and never on the `reason` text. `LINE_SHORT`: only
   * delivered quantity that isn't (fully) on an invoice yet; `REVIEW`: every other flagged answer. Absent when not
   * flagged, and on a server older than this field (treat a missing kind as `REVIEW`).
   */
  kind?: "LINE_SHORT" | "REVIEW";
  /** Who flagged it at a stop, and when (ISO), from the latest ORDER_INVOICES_NEED_REVIEW audit row. */
  flaggedAtStop?: { by: string; at: string };
}

/**
 * SA-1026: STAFF-ONLY `toCollect` on the order detail read (`GET /orders/:id`): "a check not received yet", rolled up by
 * the server from the order's invoices. Never present on a buyer, customer or driver read. Clients never compute it.
 */
export type OrderToCollectField = { toCollect?: ToCollectState };

/** W-2667: STAFF-ONLY, on the order detail read: what the counter hand-over will ask for. Absent: the invoices' own balances. */
export type OrderPickupDueField = { pickupDue?: number };

export interface CustomerPriceHistory {
  [productId: string]: {
    /** The newest remembered line's price, what "Last:" shows. Order create prices from it (a prior discount, and the sticky upsell below); old native pre-fills from it, on a Retail-tier line only. */
    lastPrice: number;
    /** SA-1072: that same line's price when staff chose it (MANUAL), else null. The only value that sticks. */
    stickyPrice: number | null;
    listPriceAtTime: number;
    /** W-1870: the tenant-zone day (YYYY-MM-DD) of the same winning row as `lastPrice`; null when it has no usable date. Never an empty string. Absent from an older server. */
    lastDay?: string | null;
    /** W-1870: that row's pack snapshot (`unitsPerBox`), so a pack line starts only from a price paid for the same pack; null for a pre-snapshot or loose row. */
    lastUnitsPerBox?: number | null;
  };
}

// ─── Multi-level units (2026-09-19) ─────────────────────────────────────────────
// See local-assets/handoff/2026-09-18/PLAN-units-po-MINIMAL.md §1-2.

/** The pack's own label when a line carries no explicit `unitLabel` (today's line). */
export const UNIT_LABEL_PIECE = "Piece" as const;

export interface UnitAwareLineInput {
  unitLabel?: string | null;
}

// ─── Draft/park line price provenance (B755) ────────────────────────────────────
// Draft-only — never sent on the actual order-create/update payload. Distinct name
// from `ReturnPriceSource` (inline-returns.ts) on purpose: a different feature's
// "where did this price come from," and reusing the name would blur the two.

/**
 * Where a parked draft line's `unitPrice` came from: a remembered price-history
 * pre-fill, or an operator-typed override. A MISSING value on a legacy draft means
 * "operator" (today's behaviour, unchanged) — only an explicit "history" tag is
 * ever treated as non-authoritative on resume.
 */
export type DraftLinePriceSource = "history" | "operator";

/**
 * #2717 M3 (SA-572 A1, SA-589): one frozen component of a FIXED (mixed-pack) order or invoice line,
 * as clients read it. `qty` is whole pieces of that component on THIS line. `displayUnitPrice4` is
 * the stored 4-dp unit price (display only, never summed, taxed or credited: I5) or null; clients
 * print it through the shared `componentSubLineText` from `@routeflow/pricing`. A plain line has no
 * components (the array is absent or empty).
 */
export interface LineComponentView {
  id?: string;
  componentProductId: string;
  name: string;
  qty: number;
  unitSku: string | null;
  unitBarcode: string | null;
  barcodeSymbology: string | null;
  displayUnitPrice4: number | null;
  position: number;
}

// ─── Batch ship + packing slips (#3168) ────────────────────────────────────────────────────────
// "Mark shipped" for several carrier (fulfillPath SHIP) orders in one action, and one printable
// packing slip per order. The api keeps a literal copy of BATCH_SHIP_OUTCOMES (it cannot value-import
// this raw-TS package, L-072); apps/api/src/orders/order-batch-ship.spec.ts pins the two equal.

/** The per-order result of a batch ship. Refusals (everything but SHIPPED*) write nothing. */
export const BATCH_SHIP_OUTCOMES = [
  "SHIPPED",
  "SHIPPED_INVOICE_PENDING",
  "NOT_CARRIER_ORDER",
  "ALREADY_SHIPPED",
  "NOT_CONFIRMED",
  "CREDIT_HOLD",
  "ORDER_CHANGED",
  "INVALID_TRACKING",
  "NOT_FOUND",
  "FAILED",
] as const;
export type BatchShipOutcome = (typeof BATCH_SHIP_OUTCOMES)[number];

/** Most orders one batch ship / packing-slip request may carry. */
export const BATCH_SHIP_MAX_ORDERS = 50;

export interface BatchShipOrderInput {
  orderId: string;
  carrier?: string;
  trackingNumber?: string;
}

export interface BatchShipRequest {
  orders: BatchShipOrderInput[];
}

export interface BatchShipResultRow {
  orderId: string;
  orderNumber: string | null;
  outcome: BatchShipOutcome;
  message: string;
  /** True when the tracking was written but the order did not ship (the tracking stays saved). */
  trackingSaved?: boolean;
}

export interface BatchShipResult {
  results: BatchShipResultRow[];
}

/** At least one of the two lists. IF-6a: `invoiceIds` print a slip from the invoice's own lines. */
export interface PackingSlipsRequest {
  orderIds?: string[];
  invoiceIds?: string[];
}

/**
 * IF-6a / IF-6b: is the "Packing slip" button shown? Admins always; an OPERATOR for the document they can open.
 * An ORDER's slip: ORDERS or DISPATCH. An INVOICE's slip (`doc: "invoice"`): also FINANCE, since billing staff open
 * invoices (box 6 = A). The default is the order rule, so a caller that passes no document keeps today's answer.
 * Everyone else, and a read that is still pending, gets no button (hidden, not disabled). Shared by web and mobile.
 */
export function mayPrintPackingSlip(
  perms: { role: string; groups: readonly string[] } | null | undefined,
  doc: "order" | "invoice" = "order",
): boolean {
  if (!perms) return false;
  if (perms.role === "TENANT_ADMIN" || perms.role === "SUPER_ADMIN") return true;
  if (perms.role !== "OPERATOR") return false;
  return (
    perms.groups.includes("ORDERS") ||
    perms.groups.includes("DISPATCH") ||
    (doc === "invoice" && perms.groups.includes("FINANCE"))
  );
}

export interface PackingSlipsResult {
  /** Signed URL of ONE pdf with a page per included order. Null when nothing could be included. */
  url: string | null;
  included: string[];
  skipped: { orderId: string; outcome: BatchShipOutcome }[];
}

/**
 * B1201/B1205: the fixed sentence shown (web toast, mobile toast/alert) when an order was SAVED but
 * its credit notes were not applied. The server's own text is never shown. Shared by web and mobile.
 */
export const CREDITS_PENDING_COPY =
  "The order was saved, but the credit memos weren't applied yet. Someone in the office needs to apply them on the order.";

// SA-1124 (SA-817): the offline staff order create. `POST /orders` with `offline: true` is staff only (403 OFFLINE_STAFF_ONLY).
// The server prices and judges at replay time; the quote is display evidence for the drift check, never a price.

/**
 * One line of what the device showed; `index` is the position in the request's `items`. Money has at most 2 decimals.
 *
 * Contract (the server compares, it never prices from this):
 * - `unitsPerBox` is the line's pack SNAPSHOT. Send null on a line sold by quantity (the product's pack size is not the
 *   line's), and the pack size on a line sold in boxes with a pack above 1. On a named-unit line (a Case, or a Piece off a
 *   pack) send the unit's factor, 1 included: the server stores it there. It is compared only where the server stored a
 *   value: a named-unit or box-split line that sends null, or another value, is flagged `unitChanged`.
 * - `unitLabel` is only for named-unit lines; null and "" are the same.
 * - `items[i].unitPrice` is sent ONLY for a real staff override. Any `unitPrice` on an item is treated as an override:
 *   that line is judged as online and never flagged for price drift.
 */
export interface OfflineQuoteLine {
  index: number;
  unitPrice: number;
  unitsPerBox: number | null;
  unitLabel: string | null;
}

/** What the device showed while offline: the order total and one entry per priced line. */
export interface OfflineQuote {
  total: number;
  lines: OfflineQuoteLine[];
}

/** One review flag on an order (`GET /orders/:id` `reviewFlags`; staff only, never in a customer read). `detail` is per kind. */
export interface OrderReviewFlagView {
  id: string;
  kind: OrderReviewFlagKindValue;
  detail: Record<string, unknown>;
  orderItemId: string | null;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: { id: string; username: string } | null;
  resolution: string | null;
}

/** `POST /orders/:id/review-flags/:flagId/resolve`: a short note (3 to 500 characters); the response is the flag. */
export interface ResolveReviewFlagRequest {
  resolution: string;
}
