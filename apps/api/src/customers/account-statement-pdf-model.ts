import { fmtPdfMoney } from "../common/pdf-money";
import type { AccountStatement, PaymentMethod } from "@routeflow/types";
import { fmtPdfDate } from "../common/pdf-date";
import type { StatementSectionKey } from "@routeflow/types";
import type { StatementView } from "./statement-view";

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
export const sectionTitle = (key: StatementSectionKey, fromDay?: string): string =>
  key === "open_before"
    ? `Open from before ${fromDay ? dayOf(fromDay) : "the period"}`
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
  credits: PdfCreditRow[];
  foot: { label: string; value: string };
  /** W-1475 PR-B: the grouped sections, or null on a page drawn without a view (the buyer's, until it moves). */
  sections: PdfSection[] | null;
  /** C7: printed when the figures are as of a day before today. */
  pastNote: string | null;
}

export function buildAccountStatementPdfModel(
  s: AccountStatement,
  view?: StatementView,
): AccountStatementPdfModel {
  // The view's day, when a view is handed in; a day before the document's own is a past statement (its today-based
  // payments and credits are not that day's, so they stay off the page).
  const day = view?.asOf ?? s.asOf;
  const past = view ? view.asOf < s.asOf : false;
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
      label: past ? `Credit on account on ${dayOf(s.asOf)}` : "Credit available",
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
    title: `Statement as of ${dayOf(day)} — ${s.customer.businessName}`,
    asOfLabel: `As of ${dayOf(day)}`,
    customerName: s.customer.businessName,
    summary,
    showCreditColumn: s.openInvoices.some((i) => i.credit > 0),
    sections: view
      ? view.sections.map((sec) => {
          const title = sectionTitle(sec.key);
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
      ? `Invoices are shown as they are today, with today's amounts and status, not as they were on ${dayOf(day)}.`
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
    payments: (past ? [] : s.recentPayments).map((p, idx) => ({
      key: `${p.date}-${p.invoiceNumber}-${idx}`,
      date: fmtPdfDate(p.date),
      what: [methodWords(p.method), p.reference, `Invoice ${p.invoiceNumber}`]
        .filter(Boolean)
        .join(" · "),
      amount: fmtMoney(p.amount),
    })),
    paymentsNote:
      !past && s.recentPaymentsTruncated
        ? `The latest ${s.recentPayments.length} payments are shown.`
        : null,
    credits: (past ? [] : s.credits).map((c) => ({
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
