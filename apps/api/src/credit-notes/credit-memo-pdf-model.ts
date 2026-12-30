import { roundMoney, sumSignedMoney } from "@routeflow/pricing";
import { tenantTodayDay } from "../common/calendar-date";
import { fmtPdfDate } from "../common/pdf-date";
import { fmtPdfMoney } from "../common/pdf-money";
import { creditNoteRemaining } from "../customers/available-credit";

/**
 * W-3658: the words and figures of the credit memo PDF, from the memo the page reads (`findOneForUser`). Layout lives in
 * `credit-memo-pdf-template.tsx`; nothing there adds or rounds.
 *
 * Money is formatted, not worked out again: the amount, applied and paid-out figures are the page's own and a row prints
 * the line's stored amount. An invoice void or a hold approved for less cuts the memo and not its lines, so line amounts
 * that add up to more than the memo are left off. "Remaining" is the page's: the note's open remainder (0 on a void memo)
 * with no expiry cut, because the page shows what is left on an expired memo too. It is a document that gives money back,
 * so it carries no payment text. The memo's reason stays off this paper: it is the staff's own note. A customer can still
 * see it on the invoice the memo is used on, where the invoice PDF prints it beside the credit.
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
  lines: Array<{ description: string | null; quantity: string | null; amount: Num | null }>;
  /** The tax stored for those lines; 0 on staff's own credit, whose lines are the whole amount. */
  linesTax: number;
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
  rows: Array<{ description: string; quantity: string | null; amount: string | null }>;
  /** True when the printed line amounts leave out tax that the credit amount holds. */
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
  const credit = roundMoney(Number(memo.amount));
  const linesTotal = sumSignedMoney(memo.lines.map((l) => Number(l.amount ?? 0)));
  // A void or a smaller approval can cut a memo: lines that don't add up to it, with their tax, print no amounts.
  const addsUp = roundMoney(linesTotal + memo.linesTax) === credit;
  const lines = memo.lines.map((l) => ({
    description: l.description?.trim() || "Credit",
    quantity: l.quantity,
    amount: l.amount != null && addsUp ? money(l.amount) : null,
  }));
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
    rows: lines.length
      ? lines
      : [{ description: "Credit", quantity: null, amount: money(memo.amount) }],
    linesAreBeforeTax: memo.linesTax > 0 && lines.some((l) => l.amount),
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
