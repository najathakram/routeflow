import {
  INVOICE_STATUS_TONE,
  invoiceStatusWord,
  type InvoiceStatusTone,
} from "./invoice-status-tone";
import { INVOICE_STATUS_VALUES, OPEN_INVOICE_STATUS_VALUES, type InvoiceStatus } from "./api/enums";

/**
 * W-1470 PR-3: the two-fact invoice status, ONE pure reader for web and mobile (SA-1554 by SA-B; words and tone by
 * SA-C, 7281812566). An invoice shows what is owed and how late, in one badge: "Sent · Overdue by 2 days".
 *
 * - **Fact 1, the payment state**, from the server's `balanceDue` against `total` (two server figures, compared, never
 *   subtracted or rounded). Partial iff 0 < balanceDue < total. Otherwise the stored state, where a stored OVERDUE reads
 *   as Sent: OVERDUE is a time fact the sweep wrote into the status column, so it can neither hide Partial nor decide
 *   lateness. A stored PARTIAL that owes the whole total reads Sent too (SA-1554 c1): the served balance counts
 *   confirmed money only, so the stored word would claim money the server does not hold. Draft, Paid, Void and
 *   Written off are their own state. Never "Paid" from a zero balance: the status writer
 *   owns PAID. The cash-only paid figure is never read (a credit-only settlement would look unpaid).
 * - **Fact 2, the time**, only while the state is open (Sent, Viewed, Partial) and money is owed. Overdue iff the
 *   server's `isOverdue`; the tenant's day gives the count, and "due today / due in N" only when the server says not
 *   overdue. The client's day never makes an overdue: past due by the client's day with the server saying no shows no
 *   time fact at all (zone loading, day edge).
 * - **Tone:** the worse fact wins (overdue danger, due today warning, else the state's own tone); Void stays grey.
 *
 * Every input is required (SA-495a pattern): a read that lacks `balanceDue` or `isOverdue` keeps the stored-status
 * view instead, and the compiler lists every caller.
 */
export interface InvoiceTwoFactInput {
  status: string;
  total: number | string;
  balanceDue: number | string;
  /** The server's overdue rule (`classifyInvoiceBalance`), in the tenant's zone. */
  isOverdue: boolean;
  dueDate: string | null | undefined;
  /** The tenant's "today", YYYY-MM-DD; null while unknown. */
  tenantDay: string | null | undefined;
  /** Did an email of it go out? Staff reads only; null = the read does not say ("Issued"). */
  emailed: boolean | null;
}

export type InvoiceTimeFact =
  | { kind: "overdue"; days: number | null }
  | { kind: "due-today" }
  | { kind: "due-in"; days: number };

export interface InvoiceTwoFactView {
  /** Fact 1 as a status key (a stored OVERDUE reads SENT; a part balance reads PARTIAL); unknown statuses as given. */
  state: string;
  stateLabel: string;
  time: InvoiceTimeFact | null;
  /** "Sent · Overdue by 2 days" */
  label: string;
  /** "Sent, overdue by 2 days": both facts as one phrase for a screen reader. */
  ariaLabel: string;
  tone: InvoiceStatusTone;
}

/** A status this build knows, and the open ones (issued and owed; a stored OVERDUE reads as Sent): both read from
 * the shared enums, never re-typed here (L-072, R-854). */
const isKnownStatus = (s: string): s is InvoiceStatus =>
  (INVOICE_STATUS_VALUES as readonly string[]).includes(s);
const isOpenStatus = (s: string): boolean =>
  (OPEN_INVOICE_STATUS_VALUES as readonly string[]).includes(s);

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const days = (n: number) => `${n} day${n === 1 ? "" : "s"}`;

/** A stored due date (ISO instant at UTC midnight, or a bare calendar day) as its calendar day; "" when absent. */
function calendarDay(iso: string | null | undefined): string {
  if (!iso) return "";
  if (DAY.test(iso)) return iso;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toISOString().slice(0, 10);
}

/** Whole calendar days from `from` to `to` (both YYYY-MM-DD). */
function dayDiff(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

function timeWord(t: InvoiceTimeFact): string {
  if (t.kind === "overdue") return t.days ? `Overdue by ${days(t.days)}` : "Overdue";
  if (t.kind === "due-today") return "Due today";
  return `Due in ${days(t.days)}`;
}

export function invoiceTwoFactView(input: InvoiceTwoFactInput): InvoiceTwoFactView {
  const { status, isOverdue, tenantDay } = input;
  const known = isKnownStatus(status);
  const open = known && isOpenStatus(status);

  // Fact 1.
  const balance = Number(input.balanceDue);
  const total = Number(input.total);
  let state = status;
  if (open) {
    if (balance > 0 && balance < total) state = "PARTIAL";
    else if (status === "OVERDUE") state = "SENT";
    // SA-1554 c1: a stored PARTIAL owing the whole total (a payment voided, or the total raised, after the write)
    // reads Sent; with nothing owed it keeps its own state.
    else if (status === "PARTIAL" && balance >= total) state = "SENT";
  }
  const stateLabel = invoiceStatusWord(state, input.emailed);

  // Fact 2.
  let time: InvoiceTimeFact | null = null;
  const due = calendarDay(input.dueDate);
  const today = tenantDay && DAY.test(tenantDay) ? tenantDay : null;
  if (open && balance > 0 && due) {
    if (isOverdue) {
      const late = today ? dayDiff(due, today) : 0;
      time = { kind: "overdue", days: late > 0 ? late : null };
    } else if (today) {
      const until = dayDiff(today, due);
      if (until === 0) time = { kind: "due-today" };
      else if (until > 0) time = { kind: "due-in", days: until };
    }
  }

  const tone: InvoiceStatusTone =
    time?.kind === "overdue"
      ? "danger"
      : time?.kind === "due-today"
        ? "warning"
        : known
          ? INVOICE_STATUS_TONE[state as InvoiceStatus]
          : "neutral";

  const word = time ? timeWord(time) : null;
  return {
    state,
    stateLabel,
    time,
    label: word ? `${stateLabel} · ${word}` : stateLabel,
    ariaLabel: word ? `${stateLabel}, ${word.charAt(0).toLowerCase()}${word.slice(1)}` : stateLabel,
    tone,
  };
}
