import type { VendorBillStatus } from "./enums";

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
  unitCost: number | null;
  /** ISO timestamp. */
  at: string;
  /** W-1477 S2a: the user who posted the entry; null when none was recorded, absent from an older server. */
  receivedBy?: { id: string; username: string } | null;
  reversesId?: string;
}

/** The linked supplier bill, when one exists. */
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

/** W-1477: one product's ordered / received / billed figures. `variance` is billed minus received (signed; never zeroed, `valueWithinCent` is display only). */
export interface PoReconciliationRow {
  productId: string;
  poLineCount: number;
  ordered: PoReconciliationQtyValue;
  received: PoReconciliationQtyValue;
  billed: PoReconciliationQtyValue;
  variance: PoReconciliationQtyValue & { valueWithinCent: boolean; qtyMatched: boolean };
}

/** W-1477: `GET /vendor-bills/po-reconciliation/:poId` (FINANCE). `bill` is null, with no rows, when the PO has no live bill. */
export interface PurchaseOrderReconciliation {
  poId: string;
  poNumber: string;
  bill: {
    id: string;
    billNumber: string;
    status: VendorBillStatus;
    taxAmount: number | null;
  } | null;
  rows: PoReconciliationRow[];
  notOnPo: Array<{ productId: string | null } & PoReconciliationQtyValue>;
  /** `roundingCents` is a signed integer: total variance minus rows and notOnPo lines. */
  totals: {
    ordered: number;
    received: number;
    billed: number;
    variance: number;
    roundingCents: number;
  };
}

/**
 * One expected (ESTIMATE) charge on a purchase order, e.g. freight or duty (W-1482). Money is in dollars, rounded once
 * by the API. `getPurchaseOrder` returns only the live ones (not voided, not reversed) as `charges`.
 */
export interface ChargeRow {
  id: string;
  poId: string;
  /** ESTIMATE: an expected charge. ACTUAL: backed by a vendor bill (W-1483 P4a-2). */
  kind: "ESTIMATE" | "ACTUAL";
  /** The bill an ACTUAL charge is backed by; null on an ESTIMATE. */
  vendorBillId?: string | null;
  basis: string;
  label: string | null;
  amount: number;
  taxAmount: number;
  effectiveAt: string;
  createdAt: string;
  voidedAt: string | null;
}
