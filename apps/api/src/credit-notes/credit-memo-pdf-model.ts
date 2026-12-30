import { tenantTodayDay } from "../common/calendar-date";
import { fmtPdfDate } from "../common/pdf-date";
import { fmtPdfMoney } from "../common/pdf-money";
import { creditNoteRemaining } from "../customers/available-credit";

/**
 * W-3658: the words and figures of the credit memo PDF, from the memo the page reads (`findOneForUser`). Layout lives in
 * `credit-memo-pdf-template.tsx`; nothing there adds or rounds.
 *
 * Money is formatted, not worked out again: the amount, applied and paid-out figures are the page's own and a row prints
 * the line's stored amount. "Remaining" is the page's: the note's open remainder (0 on a void memo) with no expiry cut,
 * because the page shows what is left on an expired memo too. It is a document that gives money back, so it carries no
 * payment text. The memo's reason is the staff's own note, which no customer sees elsewhere: it stays off the paper.
 */
type Num = number | string | { toString(): string };

export interface CreditMemoPdfSource {
  creditNoteNumber: string;
  status: string;
  createdAt: Date | string;
  expiresAt: Date | string | null;
  amount: Num;
  amountUsed: Num;
  amountApplied: number;
  paidOut: number;
  customer: { businessName: string } | null;
  invoice: { invoiceNumber: string } | null;
  lines: Array<{ description: string | null; amount: Num }>;
  /** As the page lists them (`toCreditUseLines`): newest first, an undone use marked. */
  uses: Array<{ invoiceNumber: string | null; amount: number; status: "LIVE" | "UNDONE" }>;
}

export interface CreditMemoPdfModel {
  title: string;
  number: string;
  statusLabel: "Void" | null;
  dateLabel: string;
  expiryLabel: string | null;
  customerName: string | null;
  againstLabel: string | null;
  rows: Array<{ description: string; amount: string }>;
  /** True when the rows are stored pre-tax line amounts, which need not add up to the credit amount. */
  linesAreBeforeTax: boolean;
  amount: string;
  totals: Array<{ label: string; value: string }>;
  remaining: string;
  uses: string[];
}

const money = (v: Num): string => fmtPdfMoney(Number(v));

export function buildCreditMemoPdfModel(
  memo: CreditMemoPdfSource,
  zone: string | null | undefined,
  now: Date,
): CreditMemoPdfModel {
  const voided = memo.status === "VOID";
  const expires = memo.expiresAt ? new Date(memo.expiresAt) : null;
  return {
    title: `Credit memo ${memo.creditNoteNumber}`,
    number: memo.creditNoteNumber,
    statusLabel: voided ? "Void" : null,
    dateLabel: fmtPdfDate(tenantTodayDay(zone, new Date(memo.createdAt))),
    expiryLabel: expires
      ? `${expires.getTime() <= now.getTime() ? "Expired" : "Expires"} ${fmtPdfDate(expires)}`
      : null,
    customerName: memo.customer?.businessName ?? null,
    againstLabel: memo.invoice ? `Issued against invoice ${memo.invoice.invoiceNumber}` : null,
    rows: memo.lines.length
      ? memo.lines.map((l) => ({
          description: l.description?.trim() || "Credit",
          amount: money(l.amount),
        }))
      : [{ description: "Credit", amount: money(memo.amount) }],
    linesAreBeforeTax: memo.lines.length > 0,
    amount: money(memo.amount),
    totals: [
      { label: "Applied", value: money(memo.amountApplied) },
      ...(memo.paidOut > 0 ? [{ label: "Refunded", value: money(memo.paidOut) }] : []),
    ],
    remaining: money(creditNoteRemaining({ ...memo, expiresAt: null }, now)),
    uses: memo.uses
      .filter((u) => u.status === "LIVE")
      .map((u) => `Used ${money(u.amount)} on ${u.invoiceNumber ?? "an invoice"}`),
  };
}
