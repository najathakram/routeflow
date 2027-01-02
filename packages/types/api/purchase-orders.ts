import type { VendorBillStatus } from "./enums";

/**
 * Purchase order and stock movement reads follow the shared cost rule. A caller without cost rights gets `null`
 * amounts and `costVisible: false`; an absent `costVisible` (an older server) means visible. Never read a null
 * amount as zero.
 */
export const costHidden = (r: { costVisible?: boolean } | null | undefined): boolean =>
  r?.costVisible === false;

/** The note a stock count writes on its cost correction: its own reference, no cost. Whole form, so typed text never fits. */
const COUNT_NOTE = /^Stock count STOCK_COUNT-[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;

/**
 * A cost repair writes the old and the new cost in its note ("5.2 -> 4.1"), so that note is a cost too. The API keeps a
 * literal copy (`common/cost-fields.ts`), pinned equal by `cost-withheld.spec.ts`.
 */
export const noteNamesCost = (type: string, notes: string | null | undefined): boolean =>
  type === "COST_BASIS" && /\d/.test(notes ?? "") && !COUNT_NOTE.test(notes ?? "");

/** The one line the edit screen shows when the items are read-only (the server refuses an item change with the same words). */
export const PO_ITEMS_NEED_COST_WORDS =
  "You need cost permission to change the items on this purchase order. Ask an admin.";

/**
 * W-1484: the longest internal note on a purchase order line. The API keeps a literal copy
 * (`update-purchase-order.dto.ts`, it never value-imports this package); the dto spec pins the two equal.
 */
export const PO_LINE_NOTE_MAX = 500;

/** W-1484: one entry of `PATCH purchase-orders/:id` `lineNotes`. A blank or null note clears the line's note. */
export interface PurchaseOrderLineNoteInput {
  id: string;
  note: string | null;
}

/** One row of a purchase order's receipts history (the detail page). */
export interface PurchaseOrderReceipt {
  /** The StockMovement id. */
  id: string;
  /** A receipt posted stock; a REVERSAL is the compensating entry a re-apply writes (its
   *  `reversesId` is the receipt it undoes). Quantities are PIECES. */
  kind: "RECEIPT" | "REVERSAL";
  productId: string;
  productName: string | null;
  quantity: number;
  unitCost: number | null; // null: no cost recorded, or hidden (`costVisible: false` on the order)
  /** ISO timestamp. */
  at: string;
  /** W-1477 S2a: the user who posted the entry; null when none was recorded, absent from an older server. */
  receivedBy?: { id: string; username: string } | null;
  reversesId?: string;
}

/** A linked supplier bill. */
export interface PurchaseOrderBillLink {
  id: string;
  billNumber: string;
  status: string;
}

/**
 * W-1477 S3a: the body of `POST /inventory/purchase-orders/:id/send`. No body marks the PO sent. `email: true` emails
 * the PO to its supplier with the PDF attached and marks it sent only when the email is delivered; `to` overrides the
 * supplier's address for this one send.
 */
export interface SendPurchaseOrderRequest {
  email?: boolean;
  to?: string;
}

/** W-1477 S3a: `GET /inventory/purchase-orders/:id/pdf`, a signed URL that downloads without a JWT. */
export interface PurchaseOrderPdfResponse {
  url: string;
}

/** W-1477: quantity and money for one side of the three-way match. */
export interface PoReconciliationQtyValue {
  qty: number;
  value: number;
}

/** W-1477: one product's ordered / received / billed figures. `variance` is billed minus received (signed; never zeroed, `valueWithinCent` is display only, and also true for pure case-price rounding, W-3081). */
export interface PoReconciliationRow {
  productId: string;
  poLineCount: number;
  ordered: PoReconciliationQtyValue;
  received: PoReconciliationQtyValue;
  billed: PoReconciliationQtyValue;
  variance: PoReconciliationQtyValue & { valueWithinCent: boolean; qtyMatched: boolean };
}

export interface PoReconciliationBill {
  id: string;
  billNumber: string;
  status: VendorBillStatus;
  taxAmount: number | null;
}

/** W-1477: `GET /vendor-bills/po-reconciliation/:poId` (FINANCE). `bill` is null, with no rows, when the PO has no live bill. */
export interface PurchaseOrderReconciliation {
  poId: string;
  poNumber: string;
  bill: PoReconciliationBill | null;
  /** W-3633: every live bill, oldest first (`bill` is the first); absent from an older server. */
  bills?: PoReconciliationBill[];
  rows: PoReconciliationRow[];
  notOnPo: Array<{ productId: string | null } & PoReconciliationQtyValue>;
  /** `roundingCents` is a signed integer: total variance minus rows and notOnPo lines, plus the case-price rounding of unlabelled rows (W-3081). `roundingOnly`: every difference is that rounding. */
  totals: {
    ordered: number;
    received: number;
    billed: number;
    variance: number;
    roundingCents: number;
    roundingOnly?: boolean;
  };
}

/**
 * One charge on a purchase order, e.g. freight or duty (W-1482): expected (ESTIMATE) or bill-backed (ACTUAL). Money is
 * in dollars, rounded once by the API. `getPurchaseOrder` returns only the live ones (not voided, not reversed) as `charges`.
 */
export interface ChargeRow {
  id: string;
  poId: string;
  /** ESTIMATE: an expected charge. ACTUAL: backed by a vendor bill (W-1483 P4a-2). */
  kind: "ESTIMATE" | "ACTUAL";
  /** The bill an ACTUAL charge is backed by; null on an ESTIMATE. */
  vendorBillId?: string | null;
  /** The number of that bill, on the PO detail read only (null elsewhere and on an ESTIMATE). */
  vendorBillNumber?: string | null;
  basis: string;
  label: string | null;
  /** Null when the caller has no cost rights (`costVisible: false` on the order). */
  amount: number | null;
  taxAmount: number | null;
  effectiveAt: string;
  createdAt: string;
  voidedAt: string | null;
  /** W-1483 B2: set when a post was asked for; with `postedAt` null the post stopped part way (press Post again). */
  postRequestedAt?: string | null;
  /** W-1483 B2: set once every product of the charge is in stock cost. */
  postedAt?: string | null;
}
