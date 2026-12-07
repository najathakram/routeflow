import { roundMoney } from "@routeflow/pricing";
import { sumInvoiceTotalsStrict } from "../common/money-invariants.util";
import { InvoiceStatus } from "@prisma/client";
import { parseStrictMoneyCell } from "./import-columns";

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

/** A header as the importer matches it: trimmed, NBSP and other spaces as one space, any case. */
export const normaliseHeader = (h: string): string => h.replace(/\s+/g, " ").trim().toLowerCase();

const STATUS_HEADERS = new Set(["invoice status", "status"]);
const PAYMENT_LOOKING = ["status", "balance", "paid", "outstanding"];

/**
 * The rows with the payment headers under their canonical names: "Invoice Status" / "Status" -> Invoice Status,
 * "Balance Due" and "Outstanding Amount" (each matched case-insensitively, NBSP and spacing ignored). Any other header
 * that looks like a payment column (status, balance, paid, outstanding) is returned in `unreadable`: it is never read.
 */
export function normaliseInvoiceRows(rows: readonly Row[]): { rows: Row[]; unreadable: string[] } {
  const unreadable: string[] = [];
  const out = rows.map((row) => {
    const next: Row = {};
    for (const [key, value] of Object.entries(row)) {
      const n = normaliseHeader(key);
      let target = key;
      if (STATUS_HEADERS.has(n)) target = "Invoice Status";
      else if (n === "balance due") target = "Balance Due";
      else if (n === "outstanding amount") target = "Outstanding Amount";
      else if (PAYMENT_LOOKING.some((w) => n.includes(w))) {
        if (!unreadable.includes(key.trim())) unreadable.push(key.trim());
      }
      // a canonical column keeps its first non-blank cell ("Invoice Status" before "Status")
      if (target in next && (next[target] ?? "").trim() !== "") continue;
      next[target] = value;
    }
    return next;
  });
  return { rows: out, unreadable };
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
  const balanceDue = read(first, ["Balance Due", "Outstanding Amount"], NaN);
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

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** UTC midnight of y-m-d, or null when that is not a real calendar day (2026-02-30). */
function calendarDay(y: number, m: number, d: number): Date | null {
  if (!(y >= 1900 && y <= 2200)) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
    ? date
    : null;
}

/**
 * The Invoice Date as the writer reads it. Only the formats the importer documents (importCalendarDay): YYYY-MM-DD
 * (optionally followed by a time), MM/DD/YYYY and "25 Sep 2026", each a real calendar day. A bare number (a spreadsheet
 * serial such as 45678), 07.12.2026 or any other text is null; the writer then refuses, never dates it today.
 */
export function parseImportInvoiceDate(raw: string | null | undefined): Date | null {
  const v = (raw ?? "").trim();
  if (!v) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]\S*)?$/.exec(v);
  if (iso) return calendarDay(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(v);
  if (us) return calendarDay(Number(us[3]), Number(us[1]), Number(us[2]));
  const dmy = /^(\d{1,2}) ([A-Za-z]{3,9}) (\d{4})$/.exec(v);
  if (dmy) {
    const m = MONTHS.indexOf(dmy[2]!.slice(0, 3).toLowerCase()) + 1;
    return m > 0 ? calendarDay(Number(dmy[3]), m, Number(dmy[1])) : null;
  }
  return null;
}

/** A Quantity cell: a finite number above 0 with "." decimals ("1,200" thousands are read; "1,5", Infinity are not). */
export function parseImportQuantity(raw: string | null | undefined): number | null {
  const v = (raw ?? "").trim();
  if (!/^(\d+|\d{1,3}(,\d{3})+)(\.\d+)?$|^\.\d+$/.test(v)) return null;
  const n = Number(v.replace(/,/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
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
  | "DATE_INVALID"
  | "NUMBER_DIFFERENT_IDS"
  | "COLUMN_UNREADABLE"
  | "LINES_UNREADABLE"
  | "TOTAL_NEGATIVE";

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
  "Discount Amount",
  "Shipping Charge",
  "Balance Due",
  "Outstanding Amount",
] as const;

/** Does the stated balance fit the status word? Overdue fits any balance (Zoho keeps it on part-paid and cash-paid invoices). */
function statusAgrees(status: InvoiceStatus, balance: number, total: number): boolean {
  const none = isNaN(balance);
  const paidUp = !none && balance <= 0.01;
  const untouched = !none && balance >= total - 0.01;
  switch (status) {
    case InvoiceStatus.PAID:
      return none || paidUp;
    case InvoiceStatus.PARTIAL:
      return !none && !paidUp && !untouched;
    case InvoiceStatus.SENT:
      return none || untouched;
    default:
      return true; // OVERDUE, DRAFT, VOID, WRITTEN_OFF
  }
}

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
  // One invoice number on rows with different Invoice IDs is a problem, never two invoices.
  const idsOfNumber = new Map<string, { ids: Set<string>; n: number }>();
  rows.forEach((row, i) => {
    const num = (row["Invoice Number"] ?? "").trim();
    if (!num) return;
    const e = idsOfNumber.get(num) ?? { ids: new Set<string>(), n: i + 1 };
    e.ids.add((row["Invoice ID"] ?? "").trim());
    idsOfNumber.set(num, e);
  });
  for (const [num, e] of idsOfNumber) {
    if (e.ids.size > 1)
      out.push({ invoice: num, row: e.n, column: "Invoice ID", reason: "NUMBER_DIFFERENT_IDS" });
  }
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
    else if (money.total < 0) add(firstN, "Total", "TOTAL_NEGATIVE", cellOf(first, "Total"));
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
      if (parseImportQuantity(m.row["Quantity"]) === null)
        add(m.n, "Quantity", "QUANTITY_INVALID", cellOf(m.row, "Quantity"));
    }
    // P2 the status word and the balance agree (a balance never silently overrules the word)
    if (word ? recognised : balanceStated) {
      const bd = money.balanceDue;
      if (!isNaN(bd) && (bd < -0.01 || bd > money.total + 0.01)) {
        add(
          firstN,
          filled(first["Balance Due"]) ? "Balance Due" : "Outstanding Amount",
          "BALANCE_OUT_OF_RANGE",
        );
      } else if (recognised && !statusAgrees(recognised, bd, money.total)) {
        add(firstN, "Invoice Status", "STATUS_PAYMENT_DISAGREE", word);
      }
    }
    // P3 the header covers its lines (a single-row, line-less invoice has nothing to compare, as on master)
    const hasLineMoney = invoiceRows.some(
      (r) => filled(r["Item Price"]) || filled(r["Item Total"]),
    );
    if (!hasLineMoney) {
      if (invoiceRows.length > 1) add(firstN, "Item Price", "LINES_UNREADABLE");
    } else {
      const subs = invoiceRows.map((r) => {
        const q = parseImportQuantity(r["Quantity"]) ?? 1;
        // Discount Amount is an invoice-level cell: the header formula below counts it once, so a line is valued without it here.
        const line = { ...money.lines.get(r)!, discount: 0 };
        return { subtotal: importLineSubtotal(q, line) };
      });
      const sum = sumInvoiceTotalsStrict(subs, { discountBase: "LEGACY_POST_TAX" }).subtotal;
      const statedSub = filled(first["SubTotal"]) || filled(first["Sub Total"]);
      if (statedSub && Math.abs(sum - money.subtotal) > 0.01) {
        add(firstN, filled(first["SubTotal"]) ? "SubTotal" : "Sub Total", "LINES_DIFFER_SUBTOTAL");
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
  COLUMN_UNREADABLE: (p) =>
    `The column "${p.column}" looks like a payment column but can't be read`,
  LINES_UNREADABLE: (p) =>
    `Invoice ${p.invoice} has several rows but no line prices we can read, so we can't check the lines add up to the total`,
  TOTAL_NEGATIVE: (p) =>
    `Invoice ${p.invoice} has a negative Total, and credits can't be imported here`,
  NUMBER_DIFFERENT_IDS: (p) =>
    `Invoice number ${p.invoice} appears with different ids, so we can't tell which invoice each row belongs to`,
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
  DATE_INVALID:
    "Use a date such as 2026-09-15, 09/15/2026 or 15 Sep 2026 for the Invoice Date, then upload the file again.",
  COLUMN_UNREADABLE:
    "Name it Invoice Status, Balance Due or Outstanding Amount, or remove it, then upload the file again.",
  LINES_UNREADABLE:
    "Name the line columns Item Name, Quantity, Item Price and Item Total, then upload the file again.",
  TOTAL_NEGATIVE: "Remove the invoice or fix its Total, then upload the file again.",
  NUMBER_DIFFERENT_IDS:
    "Give every row of an invoice the same Invoice ID and Invoice Number, then upload the file again.",
};

/** The one-paragraph refusal: first invoice and column, the count of other invoices, the one-step remedy. */
export function invoiceFileMessage(problems: readonly InvoiceProblem[]): string {
  const first = problems[0]!;
  const others = new Set(problems.map((p) => p.invoice));
  others.delete(first.invoice);
  const n = others.size;
  const also =
    n === 0 ? "" : ` (${n} other invoice${n === 1 ? " has" : "s have"} the same problem)`;
  return `Nothing was imported. ${SENTENCE[first.reason](first)}${also}. ${REMEDY[first.reason]}`;
}

export interface InvoiceFileRefusal {
  message: string;
  problems: InvoiceProblem[];
}

/**
 * The file as the writer must read it (payment headers under their canonical names) and its refusal: null when it is
 * safe to post, otherwise the message naming the first problem and up to 20 problems. The writer uses `rows` only.
 */
export function checkInvoiceFile(rawRows: readonly Row[]): {
  rows: Row[];
  refusal: InvoiceFileRefusal | null;
} {
  const { rows, unreadable } = normaliseInvoiceRows(rawRows);
  if (unreadable.length > 0) {
    const problems: InvoiceProblem[] = unreadable.map((column) => ({
      invoice: "",
      row: 0,
      column,
      reason: "COLUMN_UNREADABLE",
    }));
    const message = `Nothing was imported. ${SENTENCE.COLUMN_UNREADABLE(problems[0]!)}. ${REMEDY.COLUMN_UNREADABLE}`;
    return { rows, refusal: { message, problems: problems.slice(0, MAX_PROBLEMS) } };
  }
  const all = findInvoiceProblems(rows);
  if (all.length === 0) return { rows, refusal: null };
  return {
    rows,
    refusal: { message: invoiceFileMessage(all), problems: all.slice(0, MAX_PROBLEMS) },
  };
}
