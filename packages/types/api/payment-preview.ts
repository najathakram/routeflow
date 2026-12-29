// ─── Payment preview (W-1503 A3) ─────────────────────────────────────────────────────────────────────
//
// The answer of POST /invoices/payments/preview, shared by the web and mobile payment screens. The plan is
// `planAllocation` (@routeflow/pricing) over the customer's open invoices: oldest first, pins kept, the rest filled.

export interface PaymentPreviewRow {
  invoiceId: string;
  invoiceNumber: string;
  issueDate: string;
  dueDate: string | null;
  /** The server's balance. The save sends it back as this row's `seenBalance`. */
  balanceBefore: number;
  /** 0 when the payment does not reach this invoice. */
  amount: number;
  balanceAfter: number;
  /** A pinned amount the person typed ("Set by you"). The save sends `handSet: true` on it. */
  handSet: boolean;
}

/** An unconfirmed (DRAFT or PENDING) payment on a listed invoice: shown, never counted in a balance (W-769). */
export interface PaymentPreviewUnconfirmed {
  invoiceId: string;
  paymentId: string;
  paymentNumber: string | null;
  amount: number;
  status: string;
}

export interface PaymentPreviewPlan {
  ok: true;
  /** Every open invoice in allocation order, at most MAX_ALLOCATION_ROWS. */
  rows: PaymentPreviewRow[];
  allocated: number;
  excess: number;
  /** More open invoices than one payment can list; `placeable` is what this payment can place. */
  truncated: boolean;
  placeable: number;
  unconfirmed: PaymentPreviewUnconfirmed[];
  /** Post-delivery drafts not yet sent (W-2158): listed, never allocated; "Mark sent and pay" sends them first. */
  unsent?: PaymentPreviewUnsent[];
  /** W-1491 P3: the customer's other drafts (kind OTHER_DRAFT), listed beside `unsent`, never allocated. */
  drafts?: PaymentPreviewUnsent[];
}

export interface PaymentPreviewUnsent {
  invoiceId: string;
  invoiceNumber: string;
  balance: number;
  /** W-3459: the version `balance` was read from; "Mark sent and pay" sends it. */
  updatedAt?: string;
}

/** A plan that cannot be made (a pin over its balance, ...): shown on that invoice's row. */
export interface PaymentPreviewRefusal {
  ok: false;
  /** `AllocationRefusalCode` of @routeflow/pricing. */
  code: string;
  invoiceId?: string;
}

export type PaymentPreview = PaymentPreviewPlan | PaymentPreviewRefusal;
