// ─── Two-fact invoice status: the API literal (L-261) ─────────────────────────────────────────────────────────────
//
// A literal copy of packages/types/invoice-status-two-fact.ts and the words and tones of invoice-status-tone.ts it reads:
// the API never value-imports @routeflow/types (the compiled dist would require raw TypeScript), so
// invoice-two-fact-status.parity.spec.ts runs this copy and the original over every status x payment x time case and
// asserts identical output. Edit BOTH or the spec goes red. The invoice PDF badge (invoice-pdf-status.ts) reads it.
import { InvoiceStatus } from "@prisma/client";
import type { InvoiceStatusTone } from "@routeflow/types";
import { OPEN_INVOICE_STATUSES } from "./invoice-status-sets";

/**
 * The tone of an invoice by its stored status. A sent invoice that is not due is blue (info): amber means partly paid or
 * due today, red means overdue. Overdue and due-today shading is the screen's job (it needs the tenant's day).
 */
export const INVOICE_STATUS_TONE: Record<InvoiceStatus, InvoiceStatusTone> = {
  DRAFT: "neutral",
  SENT: "info",
  VIEWED: "info",
  PARTIAL: "warning",
  PAID: "success",
  OVERDUE: "danger",
  VOID: "muted",
  WRITTEN_OFF: "stone",
};

export const INVOICE_STATUS_LABEL: Record<InvoiceStatus, string> = {
  DRAFT: "Draft",
  SENT: "Issued",
  VIEWED: "Viewed",
  PARTIAL: "Partial",
  PAID: "Paid",
  OVERDUE: "Overdue",
  VOID: "Void",
  WRITTEN_OFF: "Written off",
};

/** W-3600: the stored SENT means issued; it reads "Sent" only when an email really went out (`emailed`; null = not known). */
export const invoiceStatusWord = (status: string, emailed: boolean | null | undefined): string =>
  status === "SENT" && emailed === true
    ? "Sent"
    : ((INVOICE_STATUS_LABEL as Record<string, string | undefined>)[status] ?? status);

/** The tone for a status string; a status this build does not know yet is neutral. */
export function invoiceStatusTone(status: string): InvoiceStatusTone {
  return (
    (INVOICE_STATUS_TONE as Record<string, InvoiceStatusTone | undefined>)[status] ?? "neutral"
  );
}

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
 * the Prisma enum and invoice-status-sets.ts, never re-typed here (L-072, R-854). */
const isKnownStatus = (s: string): s is InvoiceStatus =>
  (Object.values(InvoiceStatus) as readonly string[]).includes(s);
const isOpenStatus = (s: string): boolean =>
  (OPEN_INVOICE_STATUSES as readonly string[]).includes(s);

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
