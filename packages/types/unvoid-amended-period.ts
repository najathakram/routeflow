/**
 * SA-839 §3 / G7: an unvoid books the restored sale in the CURRENT month (never into the sale's or the
 * void's month). When the void sat in a month whose regulated filing is already GENERATED or LOCKED, the
 * unvoid response carries that period (`amendedPeriod`, the SA-182 `FiledPeriod` shape) and the success
 * toast adds one line saying so. Web and mobile both build the line here.
 */

import type { InvoiceRestated } from "./api/order-edit-invoice-out-of-step";

/** A filed (GENERATED or LOCKED) regulated filing period, as the API returns it. */
export interface FiledPeriod {
  periodKey: string; // "YYYY-MM"
  status: string;
  trackedCategoryId: string;
}

/** W-3626: what came back with an invoice whose order was cancelled. */
export interface SaleRestored {
  /** "as-was": as the void found it. Else reopened only, nothing delivered: changed since the void, or no record of it. */
  order: "as-was" | "changed" | "no-record";
  delivered: boolean;
}

/** What an unvoid says of the invoice's money. Nothing is on the draft yet. */
export interface UnvoidedCredit {
  /** The invoice's own credit memos: free credit this unvoid added (not `goesBack`), what the next Send adds, what stays away. */
  back: number;
  atSend: number;
  notBack: number;
  /** W-3998: of what had paid the invoice, what the next Send puts back, and what was used or paid out since. */
  goesBack: number;
  usedElsewhere: number;
  /** Free credit of the customer the invoice had before. */
  withEarlierCustomer: number;
}

/** POST /invoices/:id/unvoid: the restored DRAFT invoice plus the filed month of the void it undid. */
export interface UnvoidInvoiceResult {
  amendedPeriod?: FiledPeriod | null;
  /** W-2938: the open drafts that gave the restored goods back. */
  invoicesRestated?: InvoiceRestated[];
  credit?: UnvoidedCredit;
  saleRestored?: SaleRestored; // POST /invoices/:id/restore-sale only
}

const monthLabel = (year: number, monthIndex: number): string =>
  new Date(Date.UTC(year, monthIndex, 1)).toLocaleString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

/** The extra toast line, or null when the void's month is not filed (or the shape is unreadable). */
export function unvoidAmendedPeriodNote(
  amendedPeriod: FiledPeriod | null | undefined,
  now: Date = new Date(),
): string | null {
  const m = /^(\d{4})-(\d{2})$/.exec(amendedPeriod?.periodKey ?? "");
  if (!m) return null;
  const voidMonth = monthLabel(Number(m[1]), Number(m[2]) - 1);
  // The ledger books in UTC months (regulated/period.ts periodBucketOf).
  const bookedMonth = monthLabel(now.getUTCFullYear(), now.getUTCMonth());
  return `Restored. The void was in ${voidMonth}, which is already filed. This sale is booked in ${bookedMonth}; an amended return for ${voidMonth} may be needed.`;
}

/** W-3626: how the sale came back, its credit memos, and its money. */
function saleRestoredNotes(
  { saleRestored: s, credit }: UnvoidInvoiceResult,
  money: (amount: number) => string,
): string[] {
  const notes = [
    credit?.back ? `${money(credit.back)} credit is back.` : "",
    credit?.notBack
      ? `${money(credit.notBack)} of credit memos didn't come back. Send the invoice, then give the credit again if needed.`
      : "",
    credit?.atSend
      ? `${money(credit.atSend)} of credit memos comes back when you send the invoice, unless you lower it first.`
      : "",
    credit?.goesBack
      ? `${money(credit.goesBack)} of the customer's credit goes back on the invoice when you send it, unless you take a payment or lower it first.`
      : "",
    credit?.usedElsewhere ? `${money(credit.usedElsewhere)} was used or paid out since.` : "",
    credit?.withEarlierCustomer
      ? `${money(credit.withEarlierCustomer)} stays as credit with the earlier customer.`
      : "",
  ];
  if (!s) return notes;
  const order = {
    "as-was": s.delivered
      ? "The sale is back, delivered as before."
      : "The sale is back as before.",
    changed: "The sale is open again. It was changed after the void, so it isn't marked delivered.",
    "no-record":
      "The sale is open again. How it was before isn't on record, so it isn't marked delivered.",
  }[s.order];
  return [order, ...notes];
}

/** The unvoid toast's text: the sale that came back (W-3626), the drafts that gave the goods back (W-2938), then the filed-month line. */
export const unvoidedNote = (
  res: UnvoidInvoiceResult | undefined,
  money: (amount: number) => string,
): string =>
  [
    ...saleRestoredNotes(res ?? {}, money),
    ...(res?.invoicesRestated ?? []).map(
      (r) =>
        `${r.invoiceNumber ?? "A draft invoice"} changed from ${money(r.totalBefore)} to ${money(r.totalAfter)}.`,
    ),
    unvoidAmendedPeriodNote(res?.amendedPeriod),
  ]
    .filter(Boolean)
    .join(" ");

/**
 * SA-839 §3, the undo twin: a cancelled return or a voided credit note whose regulated reversal sat in
 * a FILED month. The correction books in the current month; the response carries `amendedPeriod`.
 */
export function undoAmendedPeriodNote(
  amendedPeriod: FiledPeriod | null | undefined,
  what: "return" | "credit memo",
  now: Date = new Date(),
): string | null {
  const m = /^(\d{4})-(\d{2})$/.exec(amendedPeriod?.periodKey ?? "");
  if (!m) return null;
  const filedMonth = monthLabel(Number(m[1]), Number(m[2]) - 1);
  const bookedMonth = monthLabel(now.getUTCFullYear(), now.getUTCMonth());
  return `This ${what} was in the ${filedMonth} filing, which is already filed. The correction is booked in ${bookedMonth}; an amended return for ${filedMonth} may be needed.`;
}
