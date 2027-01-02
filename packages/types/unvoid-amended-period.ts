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

/** W-3626: what came back with an invoice whose order was cancelled. Nothing is paid on the draft yet. */
export interface SaleRestored {
  /** "as-was": as the void found it. Else reopened only, nothing delivered: changed since the void, or no record of it. */
  order: "as-was" | "changed" | "no-record";
  delivered: boolean;
  /** What the void made customer credit, and what is left of it. */
  creditMade: number;
  creditLeft: number;
  /** Of the older credit and credit memos used on the sale, what is free now. */
  otherCredit: number;
  /** What the void took off the invoice, and how much of it the Send puts back if nothing changes before. */
  taken: number;
  goesBack: number;
}

/** POST /invoices/:id/unvoid: the restored DRAFT invoice plus the filed month of the void it undid. */
export interface UnvoidInvoiceResult {
  amendedPeriod?: FiledPeriod | null;
  /** W-2938: the open drafts that gave the restored goods back. */
  invoicesRestated?: InvoiceRestated[];
  /** W-3626: the invoice's credit memos: free credit this unvoid added, and what the void took that it did not. */
  credit?: { back: number; notBack: number };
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

/** W-3626: how the sale came back, its credit memos, and the money that is not on the invoice. */
function saleRestoredNotes(
  { saleRestored: s, credit }: UnvoidInvoiceResult,
  money: (amount: number) => string,
): string[] {
  const memos = [
    credit?.back ? `${money(credit.back)} credit is back.` : "",
    credit?.notBack
      ? `${money(credit.notBack)} of credit memos didn't come back. Send the invoice, then give the credit again if needed.`
      : "",
  ];
  if (!s) return memos;
  const order = {
    "as-was": s.delivered
      ? "The sale is back, delivered as before."
      : "The sale is back as before.",
    changed: "The sale is open again. It was changed after the void, so it isn't marked delivered.",
    "no-record":
      "The sale is open again. How it was before isn't on record, so it isn't marked delivered.",
  }[s.order];
  const left = s.creditLeft < s.creditMade ? `, ${money(s.creditLeft)} of it unused` : "";
  if (s.goesBack > 0) {
    const part = s.goesBack < s.taken ? `${money(s.goesBack)} of ` : "";
    return [
      order,
      ...memos,
      `Send it as it is, with no new payment, and ${part}the ${money(s.taken)} that paid it goes back on the invoice.`,
    ];
  }
  return [
    order,
    ...memos,
    s.creditMade > 0 ? `${money(s.creditMade)} paid stays as customer credit${left}.` : "",
    s.otherCredit > 0
      ? `${money(s.otherCredit)} of the credit this invoice used can be applied again after you send it.`
      : "",
  ];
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
