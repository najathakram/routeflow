import { roundMoney } from "@routeflow/pricing";
import { sumInvoiceTotalsStrict } from "../common/money-invariants.util";
import { InvoiceStatus } from "@prisma/client";
import { parseStrictMoneyCell } from "./import-columns";
import { parseImportNumber } from "./parse-import-number";

// B1405 (panel 2026-12-07, option O5). The one place that says what the old invoice importer READS and when a file is
// safe to post. importInvoices calls `checkInvoiceFile(rows)` straight after parsing and before any write, and the writer
// uses the same helpers below (status, paid amount, line subtotal, date, grouping, money cells), so the check and the
// write cannot drift. Pure: no Prisma, no Nest.

type Row = Record<string, string>;

// ---- what the importer reads ----------------------------------------------------------------------------------------

/** The cell that groups rows into one invoice: "Invoice ID", else "Invoice Number" (each trimmed). */
export function invoiceGroupId(row: Row): string {
  return (row["Invoice ID"] ?? "").trim() || (row["Invoice Number"] ?? "").trim();
}

/** The ONE status recogniser. Null = a word the importer does not know (blank is the caller's case). */
export function recogniseInvoiceStatus(word: string | null | undefined): InvoiceStatus | null {
  const s = (word || "").toLowerCase().trim();
  if (s === "closed" || s === "paid") return InvoiceStatus.PAID;
  if (s === "overdue") return InvoiceStatus.OVERDUE;
  if (s === "draft") return InvoiceStatus.DRAFT;
  if (s.includes("partial")) return InvoiceStatus.PARTIAL;
  if (s === "void" || s === "voided") return InvoiceStatus.VOID;
  if (s === "write off" || s === "write-off" || s === "written off" || s === "written-off")
    return InvoiceStatus.WRITTEN_OFF;
  if (s === "sent" || s === "open" || s === "unpaid" || s === "viewed") return InvoiceStatus.SENT;
  return null;
}

export type InvoiceMoney =
  | {
      ok: true;
      total: number;
      subtotal: number;
      discount: number;
      shippingFee: number;
      /** NaN = the Balance Due cell is absent (the status logic relies on that). */
      balanceDue: number;
      lines: Map<Row, { unitPrice: number; discount: number; itemTotal: number | null }>;
    }
  | { ok: false; reason: string };

/**
 * #2190: read every money cell of one invoice group with the strict cell check shared with the
 * products/customers path. A blank cell is absent (today's default: 0, or NaN for Balance Due); a
 * non-blank cell that is not a number (or overflows Decimal(10,2)) fails the group with a reason
 * naming the column header as it was read. Negative values are legitimate on an invoice.
 */
export function readInvoiceMoney(invoiceRows: Row[]): InvoiceMoney {
  let reason: string | null = null;
  const read = (row: Row, headers: string[], absent: number): number => {
    for (const header of headers) {
      const raw = row[header];
      if (raw == null || String(raw).trim() === "") continue;
      const r = parseStrictMoneyCell(String(raw), { allowNegative: true });
      if (r.ok) return r.value;
      reason ??= `${header}: ${r.reason}`;
      return absent;
    }
    return absent;
  };
  const first = invoiceRows[0]!;
  const total = read(first, ["Total"], 0);
  const subtotal = read(first, ["SubTotal", "Sub Total"], 0);
  const discount = read(first, ["Entity Discount Amount", "Discount Amount"], 0);
  const shippingFee = read(first, ["Shipping Charge"], 0);
  const balanceDue = read(first, ["Balance Due", "Balance", "Outstanding Amount"], NaN);
  const lines: Map<Row, { unitPrice: number; discount: number; itemTotal: number | null }> =
    new Map();
  for (const row of invoiceRows) {
    // W-924: an absent Item Total (null) is not a stated 0.00; only the absent cell falls back to qty x price.
    const itemTotal = read(row, ["Item Total"], NaN);
    lines.set(row, {
      unitPrice: read(row, ["Item Price"], 0),
      discount: read(row, ["Discount Amount"], 0),
      itemTotal: Number.isNaN(itemTotal) ? null : itemTotal,
    });
  }
  if (reason) return { ok: false, reason };
  return { ok: true, total, subtotal, discount, shippingFee, balanceDue, lines };
}

/** The status the writer gives an invoice: the file's word, overruled by a stated balance (Zoho can say Overdue for cash-paid). */
export function resolveImportStatus(
  statusWord: string | null | undefined,
  balanceDue: number,
  total: number,
): InvoiceStatus {
  const word = recogniseInvoiceStatus(statusWord) ?? InvoiceStatus.SENT;
  if (word === InvoiceStatus.DRAFT) return InvoiceStatus.DRAFT;
  if (word === InvoiceStatus.VOID) return InvoiceStatus.VOID;
  if (word === InvoiceStatus.WRITTEN_OFF) return InvoiceStatus.WRITTEN_OFF;
  // Balance is effectively zero → fully paid, regardless of what Zoho shows
  if (!isNaN(balanceDue) && total > 0 && balanceDue <= 0.01) return InvoiceStatus.PAID;
  // Partial payment recorded
  if (!isNaN(balanceDue) && total > 0 && balanceDue < total - 0.01) return InvoiceStatus.PARTIAL;
  // No balance info available — trust the Zoho status label
  return word;
}

/** The synthetic payment the writer records for a PAID or PARTIAL invoice (B779: every monetary write rounded). */
export function importPaidAmount(status: InvoiceStatus, balanceDue: number, total: number): number {
  if (!isNaN(balanceDue)) return roundMoney(total - balanceDue);
  return status === InvoiceStatus.PAID ? total : 0;
}

/** One line's subtotal as the writer stores it. The file's Item Total wins; qty x price - discount only when it is absent. */
export function importLineSubtotal(
  qty: number,
  line: { unitPrice: number; discount: number; itemTotal: number | null },
): number {
  // scan-ok: money-rederive — an imported CSV line has no case pack: the file's Item Total wins; the plain qty x price fallback is what the row states (unchanged by #2190); W-924: it applies only when the Item Total cell is absent, a stated 0.00 stays 0.00.
  return roundMoney(line.itemTotal ?? qty * line.unitPrice - line.discount);
}

/** The Invoice Date as the writer reads it; null = absent or not a date (the writer then refuses, never dates it today). */
export function parseImportInvoiceDate(raw: string | null | undefined): Date | null {
  const v = (raw ?? "").trim();
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

// ---- the check -------------------------------------------------------------------------------------------------------

export type InvoiceProblemReason =
  | "STATUS_MISSING"
  | "STATUS_UNKNOWN"
  | "VALUE_DIFFERS"
  | "STATUS_PAYMENT_DISAGREE"
  | "BALANCE_OUT_OF_RANGE"
  | "LINES_EXCEED_TOTAL"
  | "LINES_DIFFER_SUBTOTAL"
  | "TOTAL_MISSING"
  | "QUANTITY_INVALID"
  | "DATE_INVALID";

export interface InvoiceProblem {
  invoice: string;
  /** 1-based data row (the header is not counted). */
  row: number;
  column: string;
  reason: InvoiceProblemReason;
  /** The offending cell text, when one exists. */
  value?: string;
}

const MAX_PROBLEMS = 20;
const REMEDY_STATUS =
  "Add an Invoice Status column, such as Paid, Open or Partially Paid, to every invoice, then upload the file again.";

const filled = (v: string | null | undefined): boolean => (v ?? "").trim() !== "";
const cellOf = (row: Row, key: string): string => String(row[key] ?? "").trim();

/** Every cell the importer reads from an invoice's FIRST row; a later row of the same invoice may not state another value. */
const INVOICE_LEVEL = [
  "Customer Name",
  "Company Name",
  "Invoice Date",
  "Due Date",
  "Invoice Status",
  "Total",
  "SubTotal",
  "Sub Total",
  "Entity Discount Amount",
  "Shipping Charge",
  "Balance Due",
  "Balance",
  "Outstanding Amount",
] as const;

/** Judges the decoded rows against what importInvoices reads. Returns every problem found (empty = safe to post). */
export function findInvoiceProblems(rows: readonly Row[]): InvoiceProblem[] {
  const groups = new Map<string, { row: Row; n: number }[]>();
  rows.forEach((row, i) => {
    const id = invoiceGroupId(row);
    if (!id) return; // the writer reports a row with no invoice id
    const g = groups.get(id) ?? [];
    g.push({ row, n: i + 1 });
    groups.set(id, g);
  });
  const out: InvoiceProblem[] = [];
  for (const [invoice, members] of groups) {
    const invoiceRows = members.map((m) => m.row);
    const first = invoiceRows[0]!;
    const firstN = members[0]!.n;
    if (!cellOf(first, "Customer Name") && !cellOf(first, "Company Name")) continue; // the writer skips it
    const money = readInvoiceMoney(invoiceRows);
    if (!money.ok) continue; // the writer skips the whole invoice and reports the cell
    const add = (n: number, column: string, reason: InvoiceProblemReason, value?: string) =>
      out.push({ invoice, row: n, column, reason, ...(value ? { value } : {}) });

    // P2 one invoice, one set of invoice-level values
    for (const m of members.slice(1)) {
      for (const k of INVOICE_LEVEL) {
        if (filled(m.row[k]) && cellOf(m.row, k) !== cellOf(first, k)) add(m.n, k, "VALUE_DIFFERS");
      }
    }
    // P6 date
    if (!parseImportInvoiceDate(first["Invoice Date"]))
      add(firstN, "Invoice Date", "DATE_INVALID", cellOf(first, "Invoice Date"));
    // P4 total
    if (!filled(first["Total"])) add(firstN, "Total", "TOTAL_MISSING");
    // P1 status stated
    const word = cellOf(first, "Invoice Status");
    const recognised = word ? recogniseInvoiceStatus(word) : null;
    const balanceStated = filled(first["Balance Due"]) || filled(first["Outstanding Amount"]);
    if (word && !recognised) add(firstN, "Invoice Status", "STATUS_UNKNOWN", word);
    else if (!word && !(balanceStated && money.total > 0))
      add(firstN, "Invoice Status", "STATUS_MISSING");
    // P5 quantity
    for (const m of members) {
      if (!filled(m.row["Quantity"])) continue;
      const q = parseImportNumber(m.row["Quantity"]);
      if (!(q > 0)) add(m.n, "Quantity", "QUANTITY_INVALID", cellOf(m.row, "Quantity"));
    }
    // P2 status agrees with payment
    if (word ? recognised : balanceStated) {
      const status = resolveImportStatus(word, money.balanceDue, money.total);
      const paid = importPaidAmount(status, money.balanceDue, money.total);
      const bd = money.balanceDue;
      if (!isNaN(bd) && (bd < -0.01 || bd > money.total + 0.01)) {
        add(
          firstN,
          filled(first["Balance Due"]) ? "Balance Due" : "Balance",
          "BALANCE_OUT_OF_RANGE",
        );
      } else if (
        (status === InvoiceStatus.PAID && Math.abs(paid - money.total) > 0.01) ||
        (status === InvoiceStatus.PARTIAL && !(paid > 0.01 && paid < money.total - 0.01))
      ) {
        add(firstN, "Invoice Status", "STATUS_PAYMENT_DISAGREE", word);
      }
    }
    // P3 the header covers its lines (a group with no line money has nothing to compare, as on master)
    const hasLineMoney = invoiceRows.some(
      (r) => filled(r["Item Price"]) || filled(r["Item Total"]),
    );
    if (hasLineMoney) {
      const subs = invoiceRows.map((r) => {
        const q = parseImportNumber(r["Quantity"] || "1") || 1;
        return { subtotal: q > 0 ? importLineSubtotal(q, money.lines.get(r)!) : 0 };
      });
      const sum = sumInvoiceTotalsStrict(subs, { discountBase: "LEGACY_POST_TAX" }).subtotal;
      const statedSub = filled(first["SubTotal"]) || filled(first["Sub Total"]);
      if (statedSub) {
        if (Math.abs(sum - money.subtotal) > 0.01)
          add(
            firstN,
            filled(first["SubTotal"]) ? "SubTotal" : "Sub Total",
            "LINES_DIFFER_SUBTOTAL",
          );
      } else if (money.total - money.shippingFee + money.discount + 0.01 < sum) {
        add(firstN, "Total", "LINES_EXCEED_TOTAL");
      }
    }
  }
  return out;
}

const SENTENCE: Record<InvoiceProblemReason, (p: InvoiceProblem) => string> = {
  STATUS_MISSING: (p) =>
    `Invoice ${p.invoice} has no Invoice Status, so we can't tell whether it's paid or still open`,
  STATUS_UNKNOWN: (p) =>
    `Invoice ${p.invoice} has the status "${p.value}", which isn't one we recognise (use Paid, Open, Partially Paid, Overdue, Draft, Void or Written Off)`,
  VALUE_DIFFERS: (p) =>
    `Invoice ${p.invoice} gives a different ${p.column} on row ${p.row} than on its first row; the invoice-level columns must repeat the same value on every row`,
  STATUS_PAYMENT_DISAGREE: (p) =>
    `Invoice ${p.invoice} says ${p.value} but its Balance Due and Total don't agree with that`,
  BALANCE_OUT_OF_RANGE: (p) =>
    `Invoice ${p.invoice} has a ${p.column} that is below 0 or above its Total`,
  LINES_EXCEED_TOTAL: (p) =>
    `Invoice ${p.invoice}'s lines add up to more than its Total, which must be the whole invoice's total repeated on each of its rows`,
  LINES_DIFFER_SUBTOTAL: (p) => `Invoice ${p.invoice}'s lines don't add up to its ${p.column}`,
  TOTAL_MISSING: (p) => `Invoice ${p.invoice} has no Total`,
  QUANTITY_INVALID: (p) =>
    `Invoice ${p.invoice} has the Quantity "${p.value}" on row ${p.row}, which isn't a number above zero`,
  DATE_INVALID: (p) =>
    p.value
      ? `Invoice ${p.invoice} has the Invoice Date "${p.value}", which isn't a date we can read`
      : `Invoice ${p.invoice} has no Invoice Date`,
};

const REMEDY: Record<InvoiceProblemReason, string> = {
  STATUS_MISSING: REMEDY_STATUS,
  STATUS_UNKNOWN: "Change it to one of those words, then upload the file again.",
  VALUE_DIFFERS: "Repeat the same value on every row of the invoice, then upload the file again.",
  STATUS_PAYMENT_DISAGREE: "Fix the status or the Balance Due, then upload the file again.",
  BALANCE_OUT_OF_RANGE: "Fix the Balance Due, then upload the file again.",
  LINES_EXCEED_TOTAL: "Put the whole invoice's total on each row, then upload the file again.",
  LINES_DIFFER_SUBTOTAL: "Fix the lines or the SubTotal, then upload the file again.",
  TOTAL_MISSING: "Add the invoice's Total, then upload the file again.",
  QUANTITY_INVALID: "Fix the Quantity (or leave it blank for 1), then upload the file again.",
  DATE_INVALID: "Add the Invoice Date, then upload the file again.",
};

/** The one-paragraph refusal: first invoice and column, the count of other invoices, the one-step remedy. */
export function invoiceFileMessage(
  problems: readonly InvoiceProblem[],
  hasBareBalance: boolean,
): string {
  const first = problems[0]!;
  const others = new Set(problems.map((p) => p.invoice));
  others.delete(first.invoice);
  const n = others.size;
  const also =
    n === 0 ? "" : ` (${n} other invoice${n === 1 ? " has" : "s have"} the same problem)`;
  const bare =
    first.reason === "STATUS_MISSING" && hasBareBalance
      ? ' A column named "Balance" is not read as a payment status; name it Balance Due.'
      : "";
  return `Nothing was imported. ${SENTENCE[first.reason](first)}${also}. ${REMEDY[first.reason]}${bare}`;
}

export interface InvoiceFileRefusal {
  message: string;
  problems: InvoiceProblem[];
}

/** Null when the file is safe to post; otherwise the refusal (up to 20 problems, message naming the first). */
export function checkInvoiceFile(rows: readonly Row[]): InvoiceFileRefusal | null {
  const all = findInvoiceProblems(rows);
  if (all.length === 0) return null;
  const bare = rows.some((r) => filled(r["Balance"]));
  return { message: invoiceFileMessage(all, bare), problems: all.slice(0, MAX_PROBLEMS) };
}
