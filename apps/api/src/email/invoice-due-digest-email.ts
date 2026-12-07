import { escapeHtml } from "../common/html-escape";
import { renderEmailLayout } from "./email-layout";

/** W-1489: one invoice line of the daily staff digest. `offset`: days from the due day (negative = before it). */
export interface DueDigestRow {
  invoiceNumber: string;
  customerName: string;
  balance: number;
  dueDate: string;
  offset: number;
}

/** Longest table the email renders; the subject keeps the true total. */
const MAX_DIGEST_ROWS = 100;

const usd = (n: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(n);

/** "due in 3 days", "due today", "1 day late". */
export function dueOffsetLabel(offset: number): string {
  if (offset === 0) return "due today";
  const n = Math.abs(offset);
  const days = `${n} day${n === 1 ? "" : "s"}`;
  return offset < 0 ? `due in ${days}` : `${days} late`;
}

export function dueDigestSubject(count: number): string {
  return `Invoices due - ${count} need${count === 1 ? "s" : ""} a look`;
}

/** The digest body in the house layout. Every dynamic value is escaped; customer names are tenant-typed strings. */
export function buildInvoiceDueDigestEmail(params: {
  businessName: string | null;
  rows: DueDigestRow[];
}): { html: string; text: string } {
  const shown = params.rows.slice(0, MAX_DIGEST_ROWS);
  const overflow = params.rows.length - shown.length;
  const cell = "padding:8px 12px;border-bottom:1px solid #f0f0f0;font-size:14px;color:#1D2A3D;";
  const rowsHtml =
    shown
      .map(
        (r) => `
        <tr>
          <td style="${cell}">${escapeHtml(r.invoiceNumber)}</td>
          <td style="${cell}">${escapeHtml(r.customerName)}</td>
          <td style="${cell}">${escapeHtml(dueOffsetLabel(r.offset))} (${escapeHtml(r.dueDate)})</td>
          <td style="${cell}text-align:right;">${escapeHtml(usd(r.balance))}</td>
        </tr>`,
      )
      .join("") +
    (overflow > 0
      ? `<tr><td colspan="4" style="padding:8px 12px;font-size:13px;color:#9ca3af;font-style:italic;">...and ${escapeHtml(String(overflow))} more</td></tr>`
      : "");
  const bodyHtml = `
          <p style="margin:0 0 24px;font-size:15px;color:#374151;">
            ${escapeHtml(String(params.rows.length))} unpaid invoice${params.rows.length === 1 ? " is" : "s are"} coming due or late today:
          </p>
          <table width="100%" cellpadding="0" cellspacing="0">${rowsHtml}</table>
          <p style="margin:24px 0 0;font-size:13px;color:#9ca3af;">
            This is a daily summary. Invoices paid since are never listed. You can turn this digest off in your account preferences.
          </p>`;
  const bodyText = [
    `${params.rows.length} unpaid invoice${params.rows.length === 1 ? " is" : "s are"} coming due or late today:`,
    shown
      .map(
        (r) =>
          `${r.invoiceNumber} - ${r.customerName} - ${dueOffsetLabel(r.offset)} (${r.dueDate}) - ${usd(r.balance)}`,
      )
      .join("\n") + (overflow > 0 ? `\n...and ${overflow} more` : ""),
    "This is a daily summary. Invoices paid since are never listed. You can turn this digest off in your account preferences.",
  ];
  const name = params.businessName?.trim();
  return renderEmailLayout({
    look: name ? { kind: "tenant", name } : { kind: "neutral" },
    heading: "Invoices Due",
    bodyHtml,
    bodyText,
    footerNote: "You are getting this because due-date alerts are on for your business.",
  });
}
