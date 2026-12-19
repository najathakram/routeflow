import type {
  CollectionEntryKindValue,
  CollectionOutcomeValue,
  ContactChannelValue,
} from "./enums";

/** W-1490: the Follow up worklist, one shape for the API reader and the web view (GET /collections/follow-up). */
export interface FollowUpRow {
  invoiceId: string;
  invoiceNumber: string | null;
  customerId: string;
  customerName: string;
  /** W-1985: the customer's collector (a staff user id; the web names it from the staff list), null = Unassigned. */
  collectorUserId: string | null;
  /** W-1986: the customer's latest logged contact (ISO time, the staff username, the channel), null when none; the web warns inside 3 days. */
  lastContact: {
    at: string;
    /** The staff username, null when the user is gone. */
    by: string | null;
    byId: string | null;
    /** W-1493: the invoice the contact was about (a reminder), null for a call or a statement; the web sends at once only for ANOTHER invoice. */
    invoiceId?: string | null;
    channel: ContactChannelValue | null;
  } | null;
  /** The stored due day, YYYY-MM-DD. */
  dueDate: string;
  /** Total minus confirmed payments, rounded to cents (pending checks are not subtracted). */
  balanceDue: number;
  /** PENDING (post-dated) payments on file, shown BESIDE the balance and never subtracted (display only). */
  pendingAmount: number;
  /** Whole tenant calendar days past the due day (always >= 1 here), computed on the server. */
  daysOverdue: number;
  /** W-1983: the promise to pay on the invoice: live (`missed` false, listed under Promised) or past its date (missed); else null. */
  promise: { amount: number; date: string; missed: boolean } | null;
  /** W-1984: the open dispute (staff flag only, moves no money; listed under Disputed, never on Overdue); else null. `by` is the opener's username. */
  dispute: { reason: string; openedAt: string; by: string | null } | null;
  /** W-2355: a live "Review later" hold (listed under Later, never on Overdue); `backOn` is the tenant day the row returns. Else null. */
  snooze: { backOn: string } | null;
  /** W-2355: an Overdue row whose hold ended and nothing touched it since: it leads the list. */
  backToday: boolean;
  /** W-2355: the latest staff check on the invoice (an answer, contact, promise or dispute step); `on` is the tenant-local day. Null when never checked. */
  lastReview: {
    on: string;
    kind: CollectionEntryKindValue;
    outcome: CollectionOutcomeValue | null;
    by: string | null;
  } | null;
}

/** W-2355: POST /collections/answers. The stored answers are Not received and Review later; `backOn` is the tenant day the row returns (REVIEW_LATER needs it). */
export interface FollowUpAnswerInput {
  invoiceId: string;
  outcome: Extract<CollectionOutcomeValue, "NOT_RECEIVED" | "REVIEW_LATER">;
  backOn?: string;
  note?: string;
}

export interface FollowUpPage {
  rows: FollowUpRow[];
  /** The tenant's daily batch (policy `invoicing.followUpDailyBatch`): the default page size. */
  batch: number;
  /** True when more rows follow this page. */
  hasMore: boolean;
}

/** W-1493 PR-3: one entry of GET /collections/contacts (every kind: contacts, promises, disputes, notes); `by` is the sender's username, "RouteFlow support" when no user sent it, null when the user is gone. */
export interface ContactEntryRow {
  id: string;
  customerId: string;
  invoiceId: string | null;
  kind: CollectionEntryKindValue;
  channel: ContactChannelValue | null;
  outcome: CollectionOutcomeValue | null;
  note: string;
  /** Decimal as a string, set on a promise entry. */
  promiseAmount: string | null;
  /** Calendar day, set on a promise entry. */
  promiseDate: string | null;
  userId: string | null;
  by: string | null;
  createdAt: string;
}

/** GET /collections/contacts: newest first; `lastContact` is present only on a customer read (null when none). */
export interface ContactListPage {
  rows: ContactEntryRow[];
  hasMore: boolean;
  lastContact?: FollowUpRow["lastContact"];
}
