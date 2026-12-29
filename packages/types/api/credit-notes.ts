import type { CreditNoteErrorCode } from "./error-codes";

/**
 * Credit-note request/response shapes shared by web and mobile (#2648). The server is
 * apps/api/src/credit-notes (credit-notes.controller.ts, credit-note-reissue.service.ts).
 */

/** W-3361: what was paid out of a return's credit memo. Undoing the return bills it on a new invoice when `canBill`. */
export interface ReturnCashLeft {
  amount: number;
  /** Every pay-out was in cash (not a check, card or transfer). */
  inCash: boolean;
  canBill: boolean;
  /** Another return of the same sale keeps too much credit, so this undo is refused (RETURN_CREDIT_CONSUMED). */
  overCredited?: boolean;
  /** The invoice the goods were sold on, as the other place for the balance (previews only). */
  older?: OlderInvoiceChoice | null;
}

/** W-3361: `owes` is what the older invoice owes after the undo. With `why` only the new invoice is offered. */
export type OlderInvoiceChoice =
  | {
      invoiceId: string;
      invoiceNumber: string;
      owes: number;
      dueDate: string | Date | null;
      opensAgain: boolean;
    }
  | { invoiceNumber: string | null; why: "SEVERAL" | "CLOSED" | "TILL" | "SHORT" };

/** The older invoice after the undo, or as a second undo finds it. */
export interface OlderInvoiceNow {
  invoiceNumber: string;
  owes: number;
}

/** GET /credit-notes/:id/void-preview: what a void-with-reversal would un-apply, and any refusal. */
export interface CreditNoteVoidPreview {
  /** Server text for logs only: the UI never renders it (#2418); it maps `refusalCode` to fixed copy. */
  refusal: string | null;
  refusalCode: CreditNoteErrorCode | null;
  restoresTotal: number;
  invoices: Array<{
    invoiceId: string;
    invoiceNumber: string;
    amount: number;
    statusBefore: string;
    statusAfter: string;
  }>;
  /**
   * B1660: the live return (not CANCELLED/REJECTED) this note backs, or null. Its undo is that return's cancel. Optional
   * only for a server deployed before B1660.
   */
  backingReturn?: {
    id: string;
    returnNumber: string;
    kind: "STANDARD" | "INLINE";
    status: string;
  } | null;
  /** W-3361: null when nothing was paid out, or some use of the memo is unexplained (its undo is then refused). */
  cash?: ReturnCashLeft | null;
}

/**
 * POST /credit-notes/:id/reissue (with an Idempotency-Key header): an amount/line edit. The server
 * voids the note with reversal and mints an unapplied replacement for the same customer and source
 * invoice, in one transaction. A line-linked note must restate its lines.
 */
export interface ReissueCreditNoteInput {
  amount: number;
  items?: Array<{ invoiceItemId: string; amount: number; qty?: number }>;
  /** Omitted = the old reason; the server prefixes "Replaces <old number>". */
  reason?: string;
  /** Omitted = the old expiry (refused when already past); null = no expiry. */
  expiresAt?: string | null;
}

export interface ReissueCreditNoteResult<TCreditNote = unknown> {
  voided: { id: string; creditNoteNumber: string };
  creditNote: TCreditNote;
  /** What the void took off invoices: the new note is not applied anywhere. */
  unapplied: Array<{ invoiceId: string; invoiceNumber: string; amount: number }>;
}

/**
 * GET /credit-notes/summary?today=YYYY-MM-DD (B238): the credit-notes page's status counters and money tiles, computed by the
 * server over EVERY note (never a client fetch-all that a page cap silently truncates). Money is in dollars, cent-rounded.
 */
export interface CreditNoteSummary {
  counts: { total: number; issued: number; applied: number; void: number };
  /** Σ (amount − amountUsed) over the open notes: not void, balance left, not expired. */
  openCredit: number;
  openCount: number;
  /** Non-void notes created in the 30 days before the viewer's `today`. */
  issued30Value: number;
  issued30Count: number;
  /** The reason with the most credited (non-void) value, "—" when nothing is credited. */
  topReason: string;
  topReasonPct: number;
}

/**
 * B1660 PR-3d (R-1616 / R-1652): what the save-time "Automatically apply credits" pass did with a new memo. Returned as
 * `autoApplyResult` on POST /credit-notes and POST /credit-memos (NOT `autoApplied`: that is the note's own boolean
 * column). Defined once here; the api builds it and the memo form words it.
 */
export interface MemoAutoApplyResult {
  /** The tenant's setting was ON for this save. */
  enabled: boolean;
  /** Where the pass put the credit, in the order used (settle's own application, for a products memo, is not listed). */
  applications: Array<{ invoiceId: string; invoiceNumber: string; applied: number }>;
  /** What is still on the customer's account after the pass. */
  remaining: number;
  /** ON and the customer had no unpaid invoice to take it. */
  noUnpaidInvoices: boolean;
  /** A products memo kept for its carrying order (the reservation), not released, with credit still open. */
  held: boolean;
  /** The pass failed after the memo saved; the credit stays on the account. */
  failed?: boolean;
}
