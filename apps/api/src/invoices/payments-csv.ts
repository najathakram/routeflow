import { csvCell } from "../common/csv";

import { roundMoney } from "@routeflow/pricing";
import { collectedDayOf } from "../common/calendar-date";
export const PAYMENTS_CSV_HEADER =
  "Payment#,Date,Bank Date,Customer,Invoice#,Method,Reference,Bank Charges,Amount,Status";

/**
 * The payments export (B953). Every text cell goes through the canonical guarded cell
 * (common/csv.ts); Bank Charges and Amount are `toFixed(2)` strings, so a negative amount
 * ("-12.50") hits the plain-decimal exemption and is never prefixed. Lines are joined with "\n",
 * no BOM, exactly as before.
 */
export function buildPaymentsCsv(rows: any[], zone: string | null = null): string {
  const cell = (v: string | number | null | undefined) => csvCell(v == null ? "" : String(v));
  // W-3064: the day the list filters and shows, the business's own
  const day = (v: Date | string | null | undefined) => (v ? collectedDayOf(new Date(v), zone) : "");
  const lines = rows.map((r) =>
    [
      cell(r.paymentNumber ?? ""),
      cell(day(r.paidAt)),
      cell(day(r.settledAt)),
      cell(r.invoice?.customer?.businessName ?? ""),
      cell(r.invoice?.invoiceNumber ?? ""),
      cell(r.method ?? ""),
      cell(r.reference ?? ""),
      cell(r.bankCharges != null ? roundMoney(Number(r.bankCharges)).toFixed(2) : ""),
      cell(roundMoney(Number(r.amount)).toFixed(2)),
      cell(r.status ?? ""),
    ].join(","),
  );
  return [PAYMENTS_CSV_HEADER, ...lines].join("\n");
}
