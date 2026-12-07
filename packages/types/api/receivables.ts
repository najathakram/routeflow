/**
 * SA-1551 (row 38): the ONE receivables reader's shared contract. The API answers every "what is owed on a SET of
 * invoices" question through `readReceivables` (`apps/api/src/receivables/receivables-reader.ts`), the sums and the
 * aging buckets come from `@routeflow/pricing` (`packages/pricing/src/receivables.ts`), and web and mobile read these
 * shapes. `AGING_BUCKET_VALUES` is pinned equal to pricing's `AGING_BUCKETS` by `receivables.spec.ts` there.
 */

/**
 * What an invoice row is to the receivables figures (kind follows the invoice status only, SA-1551 section 4):
 * - `OWED`: an issued invoice (SENT, VIEWED, PARTIAL, OVERDUE) with a balance. The only kind that is aged.
 * - `DELIVERED_NOT_INVOICED`: a DRAFT whose order is DELIVERED or REFUSED, with a balance. Never aged, never in `owed`.
 * - `OTHER_DRAFT`: every other DRAFT with a balance (order still open, no order). A count and a total, summed into nothing.
 */
export const RECEIVABLE_KIND_VALUES = ["OWED", "DELIVERED_NOT_INVOICED", "OTHER_DRAFT"] as const;
export type ReceivableKind = (typeof RECEIVABLE_KIND_VALUES)[number];

/**
 * The aging ladder (row 26 PDF): `current` = no due date or 0 days late (the due day is grace, RF-202); then
 * 1..N, N+1..2N, 2N+1..3N and over 3N days late, N = the interval (30 by default).
 */
export const AGING_BUCKET_VALUES = ["current", "b1", "b2", "b3", "b4"] as const;
export type AgingBucket = (typeof AGING_BUCKET_VALUES)[number];

/** One invoice that still has a balance, as the reader returns it. Dates are ISO strings on the wire. */
export interface ReceivableRowDto {
  invoiceId: string;
  invoiceNumber: string;
  customerId: string;
  kind: ReceivableKind;
  status: string;
  total: number;
  /** Σ CONFIRMED payments (cash, credit-note and advance applications). PENDING and DRAFT payments never count. */
  confirmedPaid: number;
  /** `max(0, roundMoney(total - confirmedPaid))`: never negative, never lowers another invoice. */
  balance: number;
  dueDate: string | null;
  issueDate: string;
  /** Set when the invoice was ever sent: a DELIVERED_NOT_INVOICED row with one was changed after sending. */
  sentAt: string | null;
  /** Whole tenant calendar days past the due date (0 = due today, not yet due, or no due date). */
  daysPastDue: number;
  /** The aging bucket of an `OWED` row; `null` for every other kind. */
  bucket: AgingBucket | null;
  depositAmount: number | null;
  depositDueDate: string | null;
  /** The deposit is past its due day and not yet covered by confirmed payments (an OWED row only). */
  depositOverdue: boolean;
  expectedPaymentMethod: string | null;
}

/** The money of one bucket, or of one customer. */
export interface ReceivablesTotals {
  owed: number;
  overdue: number;
  deliveredNotInvoiced: number;
  /** `owed + deliveredNotInvoiced`: the statement's open balance (SA-1164 basis), computed in pricing and nowhere else. */
  openBalance: number;
}

export interface ReceivablesSummary extends ReceivablesTotals {
  /** Owed money more than 30 days late (every bucket past the first); never the delivered line. */
  over30: number;
  /** DRAFT invoices with a balance that are neither owed nor delivered: counted, never summed into another figure. */
  otherDrafts: { count: number; total: number };
  byBucket: Record<AgingBucket, number>;
  byCustomer: Record<string, ReceivablesTotals>;
  /** W-1503 R2w: each customer's owed balance per aging bucket (a bucket with nothing owed is absent). */
  byCustomerBucket: Record<string, Partial<Record<AgingBucket, number>>>;
}

/**
 * W-1503 R2w: one column of the AR aging Summary, built by the API beside the wire key so no client rebuilds the day
 * ladder. `current` is 0..0; the last column has `toDay: null` (over the last bound).
 */
export interface ArAgingColumnWire {
  key: string;
  fromDay: number;
  toDay: number | null;
}

/** W-1503 R2w: one Summary row from the receivables reader. Amounts are the server's, never summed in a client. */
export interface ArAgingCustomerRowWire {
  customerId: string;
  businessName: string;
  /** Owed balance per wire column key (a column with nothing owed is absent). */
  buckets: Record<string, number>;
  owed: number;
  depositOverdue: boolean;
}
