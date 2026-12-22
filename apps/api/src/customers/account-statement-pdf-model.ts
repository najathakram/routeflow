import { fmtPdfMoney } from "../common/pdf-money";
import { movedToCreditWords } from "@routeflow/pricing";
import type { AccountStatement, PaymentMethod } from "@routeflow/types";
import { refundHow } from "../refunds/refund-how";
import { fmtPdfDate } from "../common/pdf-date";
import type { StatementSectionKey } from "@routeflow/types";
import type { StatementActivityView, StatementView } from "./statement-view";

/**
 * SA-1078 (W-1096) PR-3: everything the printable "Open balance" statement says, as plain strings, built from the
 * server's `AccountStatement` and nothing else. The template (`account-statement-pdf-template.tsx`) only lays these out,
 * so the words and figures are testable under Jest (which cannot load react-pdf) and no figure is ever re-derived.
 */

export const fmtMoney = (n: number): string => fmtPdfMoney(Math.abs(n));
export const dayOf = (day: string): string => fmtPdfDate(`${day}T00:00:00.000Z`);

/** What a stored method prints as. An unknown future method reads as "Payment", never as its raw code. */
const METHOD_WORDS: Record<PaymentMethod, string> = {
  CASH: "Cash",
  CHECK: "Check",
  ZELLE: "Zelle",
  ACH: "Bank transfer",
  CREDIT_CARD: "Credit card",
  OTHER: "Payment",
  CREDIT_NOTE: "Credit note",
  ADVANCE: "Advance",
};
export const methodWords = (method: string): string =>
  METHOD_WORDS[method as PaymentMethod] ?? "Payment";
/** The house tender labels (the statement's words), where an OTHER row reads "Other", not "Payment". */
export const tenderWords = (method: string): string =>
  method === "OTHER" ? "Other" : methodWords(method);

export const daysLateWords = (days: number): string =>
  `${days} ${days === 1 ? "day" : "days"} late`;

/**
 * W-1475 PR-B: a section's name, SA-C's words (C1). The same words as the aging report and the invoice: "Unpaid",
 * "Partly paid", "Paid", the age buckets, "Not sent yet" for a delivered draft, "Open from before {from}" on a period.
 */
const SECTION_WORDS: Record<Exclude<StatementSectionKey, "open_before">, string> = {
  unpaid: "Unpaid",
  partly_paid: "Partly paid",
  not_sent: "Not sent yet",
  paid: "Paid",
  current: "Current",
  b1: "1-30 days",
  b2: "31-60 days",
  b3: "61-90 days",
  b4: "Over 90 days",
};
/** SA-C C1: on a period (`fromDay` given) with the "how late" grouping the settled section is "Paid in this period". */
export const sectionTitle = (
  key: StatementSectionKey,
  fromDay?: string,
  grouping?: "status" | "aging",
): string =>
  key === "open_before"
    ? `Open from before ${fromDay ? dayOf(fromDay) : "the period"}`
    : key === "paid" && fromDay && grouping === "aging"
      ? "Paid in this period"
      : SECTION_WORDS[key];
/** "{Section} total" (C1), bold at the end of each section. */
export const sectionTotalWords = (title: string): string => `${title} total`;

export type Tone = "danger" | "success" | "plain";

export interface PdfSummaryLine {
  label: string;
  value: string;
  tone: Tone;
}
export interface PdfInvoiceRow {
  key: string;
  invoice: string;
  /** "Not sent yet" on a delivered, unsent invoice, else null (SA-1164 D3d) */
  notSent: string | null;
  due: string;
  /** null when not late */
  late: string | null;
  total: string;
  paid: string;
  credit: string;
  unpaid: string;
}
export interface PdfPaymentRow {
  key: string;
  date: string;
  what: string;
  amount: string;
}
export interface PdfCreditRow {
  key: string;
  date: string;
  what: string;
  amount: string;
}
export interface PdfSection {
  key: string;
  title: string;
  rows: PdfInvoiceRow[];
  totalLabel: string;
  total: { original: string; paid: string; remaining: string };
}
/** One line of an activity statement's ledger: a dated event and the running balance after it. */
export interface PdfLedgerRow {
  key: string;
  date: string;
  what: string;
  /** signed: a charge as "$12.00", a payment or credit as "-$12.00" */
  amount: string;
  balance: string;
}
/** W-1989: the activity statement's ledger, opening line to closing line. */
export interface PdfLedger {
  opening: { label: string; value: string };
  rows: PdfLedgerRow[];
  closing: { label: string; value: string };
}
export interface AccountStatementPdfModel {
  title: string;
  asOfLabel: string;
  customerName: string;
  summary: PdfSummaryLine[];
  /** the Credit column exists only when some row has credit applied */
  showCreditColumn: boolean;
  invoices: PdfInvoiceRow[];
  payments: PdfPaymentRow[];
  paymentsNote: string | null;
  /** PR5: one row per refund paid in the same 30 days (only on the current page, like payments) */
  refunds: PdfPaymentRow[];
  credits: PdfCreditRow[];
  foot: { label: string; value: string };
  /** W-1475 PR-B: the grouped sections, or null on a page drawn without a view (the buyer's, until it moves). */
  sections: PdfSection[] | null;
  /** C7: printed when the figures are as of a day before today. */
  pastNote: string | null;
  /** W-1989: the credit block's reminder that credit never lowers the balance due; null without credit */
  creditNote: string | null;
  /** W-1989: the dated ledger of an activity statement, else null */
  ledger: PdfLedger | null;
}

const LEDGER_WORDS = {
  payment: (e: LedgerEvent) =>
    ["Payment", methodWords(e.method ?? ""), e.reference].filter(Boolean).join(" · "),
  credit: () => "Credit applied",
  returned_payment: () => "Returned payment",
  written_off: () => "Written off",
  marked_paid: () => "Marked paid",
} as const;
type LedgerEvent = StatementActivityView["ledger"]["lines"][number];
const ledgerWords = (e: LedgerEvent): string => {
  switch (e.kind) {
    case "invoice":
      return `Invoice #${e.invoiceNumber}`;
    case "overpaid":
      return `Overpaid on ${e.invoiceNumber}`;
    default:
      return [
        LEDGER_WORDS[e.kind](e),
        e.invoiceNumber,
        e.kind === "payment" && movedToCreditWords({ amount: e.signed }),
      ]
        .filter(Boolean)
        .join(" · ");
  }
};
const signedMoney = (n: number): string => (n < 0 ? `-${fmtMoney(n)}` : fmtMoney(n));

export function buildAccountStatementPdfModel(
  s: AccountStatement,
  view?: StatementView,
): AccountStatementPdfModel {
  // The view's day, when a view is handed in; a day before the document's own is a past statement (its today-based
  // payments and credits are not that day's, so they stay off the page).
  const activity = view?.kind === "ACTIVITY" ? view : null;
  const day = activity ? activity.to : ((view as { asOf?: string } | undefined)?.asOf ?? s.asOf);
  const past = view ? day < s.asOf : false;
  const summary: PdfSummaryLine[] = view
    ? [
        {
          label: "Balance due",
          value: fmtMoney(view.totalDue),
          tone: view.totalDue > 0 ? "danger" : "success",
        },
      ]
    : [
        {
          label: "Open balance",
          value: fmtMoney(s.openBalance),
          tone: s.openBalance > 0 ? "danger" : "success",
        },
      ];
  const overdue = view ? view.overdue : s.overdue;
  if (overdue > 0) summary.push({ label: "Overdue", value: fmtMoney(overdue), tone: "danger" });
  // SA-1557 B3 (a): the credit block stays on a past-dated page, read at the request's one `now` (today's), under today's
  // date; it is never netted from any figure, so a sectioned page has no "After credit" (B6).
  if (s.creditAvailable > 0) {
    summary.push({
      // SA-C: a sectioned page always says the credit is today's: "Credit on account on {date}"
      label: view ? `Credit on account on ${dayOf(s.asOf)}` : "Credit available",
      value: fmtMoney(s.creditAvailable),
      tone: "success",
    });
    if (!view)
      summary.push({ label: "After credit", value: fmtMoney(s.afterCredit), tone: "plain" });
  }
  if (!past && s.waitingToClear > 0) {
    summary.push({ label: "Waiting to clear", value: fmtMoney(s.waitingToClear), tone: "plain" });
  }

  return {
    title: activity
      ? `Statement for ${dayOf(activity.from)} to ${dayOf(activity.to)} — ${s.customer.businessName}`
      : `Statement as of ${dayOf(day)} — ${s.customer.businessName}`,
    asOfLabel: activity
      ? `Statement period: ${dayOf(activity.from)} to ${dayOf(activity.to)}`
      : `As of ${dayOf(day)}`,
    customerName: s.customer.businessName,
    summary,
    showCreditColumn: s.openInvoices.some((i) => i.credit > 0),
    sections: view
      ? view.sections.map((sec) => {
          const title = sectionTitle(sec.key, activity?.from, activity?.grouping);
          return {
            key: sec.key,
            title,
            rows: sec.rows.map((r) => ({
              key: r.invoiceId,
              invoice: r.invoiceNumber,
              notSent: null,
              due: r.dueDay ? dayOf(r.dueDay) : "—",
              // a delivered draft is never late, and the section already says "Not sent yet"
              late:
                r.daysPastDue > 0 && r.kind !== "DELIVERED_NOT_INVOICED"
                  ? daysLateWords(r.daysPastDue)
                  : null,
              total: fmtMoney(r.total),
              paid: fmtMoney(r.paidShown),
              credit: fmtMoney(0),
              unpaid: fmtMoney(r.balance),
            })),
            totalLabel: sectionTotalWords(title),
            total: {
              original: fmtMoney(sec.totals.original),
              paid: fmtMoney(sec.totals.paid),
              remaining: fmtMoney(sec.totals.remaining),
            },
          };
        })
      : null,
    pastNote: past
      ? activity
        ? "Amounts show invoices as they are today."
        : `Payments are counted through ${dayOf(day)}. Invoice totals are shown as they are today.`
      : null,
    creditNote: view && s.creditAvailable > 0 ? "Not taken off the balance due." : null,
    ledger: activity
      ? {
          opening: {
            label: `Opening balance on ${dayOf(activity.from)}`,
            value: fmtMoney(activity.ledger.opening),
          },
          rows: activity.ledger.lines.map((e, idx) => ({
            key: `${e.day}-${e.kind}-${e.invoiceId}-${idx}`,
            date: dayOf(e.day),
            what: ledgerWords(e),
            amount: signedMoney(e.signed),
            balance: fmtMoney(e.balance),
          })),
          closing: {
            label: `Closing balance on ${dayOf(activity.to)}`,
            value: fmtMoney(activity.ledger.closing),
          },
        }
      : null,
    invoices: s.openInvoices.map((i) => ({
      key: i.id,
      invoice: i.invoiceNumber,
      // SA-1164 D3d: a delivered, unsent invoice counts but the customer cannot open it yet
      notSent: i.notSentYet ? "Not sent yet" : null,
      due: i.dueDate ? fmtPdfDate(i.dueDate) : "—",
      late: i.daysLate > 0 && !i.notSentYet ? daysLateWords(i.daysLate) : null,
      total: fmtMoney(i.total),
      paid: fmtMoney(i.paid),
      credit: fmtMoney(i.credit),
      unpaid: fmtMoney(i.unpaid),
    })),
    payments: (past || activity ? [] : s.recentPayments).map((p, idx) => ({
      key: `${p.date}-${p.invoiceNumber}-${idx}`,
      date: fmtPdfDate(p.date),
      what: [
        methodWords(p.method),
        p.reference,
        `Invoice ${p.invoiceNumber}`,
        movedToCreditWords(p),
      ]
        .filter(Boolean)
        .join(" · "),
      amount: fmtMoney(p.amount),
    })),
    refunds: (past || activity ? [] : (s.recentRefunds ?? [])).map((r, idx) => ({
      key: `${r.date}-${idx}`,
      date: fmtPdfDate(r.date),
      what: `Refunded ${refundHow(r.tender, r.reference)}`,
      amount: fmtMoney(r.amount),
    })),
    paymentsNote:
      !past && !activity && s.recentPaymentsTruncated
        ? `The latest ${s.recentPayments.length} payments are shown.`
        : null,
    // the credit rows are today's, read at the request's one clock; a past-dated page keeps them, never netted
    credits: s.credits.map((c) => ({
      key: c.id,
      date: fmtPdfDate(c.date),
      what: c.label
        ? `${c.label}, ${fmtPdfDate(c.date)}`
        : [
            c.kind === "ADVANCE" ? "Advance" : "Credit note",
            c.number,
            c.reason,
            c.expiresAt ? `Expires ${fmtPdfDate(c.expiresAt)}` : null,
          ]
            .filter(Boolean)
            .join(" · "),
      amount: fmtMoney(c.remaining),
    })),
    foot: view
      ? { label: "Balance due", value: fmtMoney(view.totalDue) }
      : { label: "Open balance", value: fmtMoney(s.openBalance) },
  };
}
