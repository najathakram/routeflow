import { roundMoney } from "@routeflow/pricing";
import { sumInvoiceTotalsStrict } from "../common/money-invariants.util";
import { InvoiceStatus } from "@prisma/client";
import { parseStrictMoneyCell } from "./import-columns";

// B1405 (panel 2026-12-07, option O5). The one place that says what the old invoice importer READS and when a file is
// safe to post. importInvoices calls `checkInvoiceFile(rows)` straight after parsing and before any write, and the writer
// uses the same helpers below (status, paid amount, line subtotal, date, grouping, money cells), so the check and the
// write cannot drift. No Nest and no database: only the Prisma enum, the pricing package and one money util.

type Row = Record<string, string>;

// ---- what the importer reads ----------------------------------------------------------------------------------------

/** The cell that groups rows into one invoice: "Invoice ID", else "Invoice Number" (each trimmed). */
export function invoiceGroupId(row: Row): string {
  return (row["Invoice ID"] ?? "").trim() || (row["Invoice Number"] ?? "").trim();
}

/** A header as the importer matches it: trimmed, NBSP and other spaces as one space, any case. */
export const normaliseHeader = (h: string): string => h.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The ONE list of columns the invoice importer reads (round 7). A header that is not on it refuses the file before any
 * write: whatever else a file carries (a payment column under another name, a description, a currency) is never read, so
 * it is never silently ignored. "Status" is the alias of "Invoice Status". The pin in the spec asserts this list equals
 * the columns importInvoices and its helpers read.
 */
export type InvoiceColumnParser = "id" | "text" | "money" | "date" | "quantity" | "status";

/**
 * Every column the importer reads, with the rule its cell is judged by: id and text (any text), money (a plain number,
 * readInvoiceMoney), date (a real calendar day, parseImportInvoiceDate), quantity (parseImportQuantity), status
 * (recogniseInvoiceStatus). A pin in the spec fails when an allowed column has no parser.
 */
export const INVOICE_COLUMN_PARSERS: Readonly<Record<string, InvoiceColumnParser>> = {
  "Invoice ID": "id",
  "Invoice Number": "id",
  "Customer Name": "text",
  "Company Name": "text",
  "Billing Address": "text",
  "Billing Street": "text",
  "Billing City": "text",
  "Billing State": "text",
  "Billing Code": "text",
  "Billing Phone": "text",
  Notes: "text",
  "Terms & Conditions": "text",
  "Invoice Date": "date",
  "Due Date": "date",
  "Payment Date": "date",
  "Last Payment Date": "date",
  "Invoice Status": "status",
  Status: "status",
  "Balance Due": "money",
  "Outstanding Amount": "money",
  "Item Name": "text",
  Quantity: "quantity",
  "Item Price": "money",
  "Item Total": "money",
  SKU: "text",
  Total: "money",
  SubTotal: "money",
  "Sub Total": "money",
  "Entity Discount Amount": "money",
  "Discount Amount": "money",
  "Shipping Charge": "money",
  "Tax Amount": "money",
  "Item Tax Amount": "money",
};

export const INVOICE_READ_COLUMNS: readonly string[] = Object.keys(INVOICE_COLUMN_PARSERS);

const CANONICAL_BY_KEY = new Map(
  INVOICE_READ_COLUMNS.map((c) => [normaliseHeader(c), c === "Status" ? "Invoice Status" : c]),
);

/** Columns that feed one field: their filled cells must agree on every row. */
const SAME_FIELD: readonly (readonly [string, string])[] = [
  ["Balance Due", "Outstanding Amount"],
  ["SubTotal", "Sub Total"],
  ["Payment Date", "Last Payment Date"],
];

export interface ColumnConflict {
  /** 1-based data row. */
  row: number;
  columns: [string, string];
  values: [string, string];
}

const filledCell = (v: string | null | undefined): boolean => (v ?? "").trim() !== "";

/** Do two filled cells say the same thing? Status words by meaning, numbers by value, anything else by text. */
function cellsAgree(canonical: string, a: string, b: string): boolean {
  const x = a.trim();
  const y = b.trim();
  if (canonical === "Invoice Status") {
    const ra = recogniseInvoiceStatus(x);
    const rb = recogniseInvoiceStatus(y);
    return ra !== null && rb !== null ? ra === rb : x.toLowerCase() === y.toLowerCase();
  }
  const nx = Number(x.replace(/[$,\s]/g, ""));
  const ny = Number(y.replace(/[$,\s]/g, ""));
  if (x !== "" && y !== "" && Number.isFinite(nx) && Number.isFinite(ny))
    return Math.abs(nx - ny) < 0.005;
  return x.toLowerCase() === y.toLowerCase();
}

/**
 * The rows with every read header under its canonical name (case, trim, NBSP and spacing ignored; "Status" is "Invoice
 * Status"). `notRead` names every header that is NOT on INVOICE_READ_COLUMNS. `conflicts` lists each row where two
 * columns that feed the same field are both filled and differ: the first non-blank cell never silently wins.
 */
export function normaliseInvoiceRows(rows: readonly Row[]): {
  rows: Row[];
  notRead: string[];
  conflicts: ColumnConflict[];
} {
  const notRead: string[] = [];
  const conflicts: ColumnConflict[] = [];
  const seen = new Set<string>();
  const out = rows.map((row, i) => {
    const next: Row = {};
    const source: Record<string, string> = {};
    for (const [key, value] of Object.entries(row)) {
      const canonical = CANONICAL_BY_KEY.get(normaliseHeader(key));
      if (canonical === undefined) {
        const name = key.trim() || "(a column with no name)";
        // a nameless header with nothing under it (a trailing comma) is not a column of data
        if (!seen.has(name) && (key.trim() !== "" || filledCell(value))) {
          seen.add(name);
          notRead.push(name);
        }
        continue;
      }
      if (canonical in next && filledCell(next[canonical])) {
        if (filledCell(value) && !cellsAgree(canonical, next[canonical]!, value))
          conflicts.push({
            row: i + 1,
            columns: [source[canonical]!.trim(), key.trim()],
            values: [next[canonical]!.trim(), value.trim()],
          });
        continue;
      }
      next[canonical] = value;
      source[canonical] = key;
    }
    for (const [a, b] of SAME_FIELD) {
      if (filledCell(next[a]) && filledCell(next[b]) && !cellsAgree(a, next[a]!, next[b]!))
        conflicts.push({ row: i + 1, columns: [a, b], values: [next[a]!.trim(), next[b]!.trim()] });
    }
    return next;
  });
  return { rows: out, notRead, conflicts };
}

/** The ONE status recogniser. Null = a word the importer does not know (blank is the caller's case). */
export function recogniseInvoiceStatus(word: string | null | undefined): InvoiceStatus | null {
  const s = (word || "").toLowerCase().trim();
  if (s === "closed" || s === "paid") return InvoiceStatus.PAID;
  if (s === "overdue") return InvoiceStatus.OVERDUE;
  if (s === "draft") return InvoiceStatus.DRAFT;
  if (s === "partial" || s === "partially paid") return InvoiceStatus.PARTIAL;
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
      /** W-1836: only what a tax column states, never the total less the rest (that can be an adjustment). */
      taxAmount: number;
      /** NaN = the Balance Due cell is absent (the status logic relies on that). */
      balanceDue: number;
      lines: Map<Row, { unitPrice: number; discount: number; itemTotal: number | null }>;
    }
  | { ok: false; reason: string; row: Row; column: string; value: string };

type BadCell = { reason: string; row: Row; column: string; value: string };

/** A plain money number: optional "-", digits with optional "," groups of exactly 3, optional "." and 1-2 decimals; a "$" prefix is stripped. */
const PLAIN_MONEY = /^(?:-?\$?|\$-)(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/;

/**
 * #2190: read every money cell of one invoice group with the strict cell check shared with the
 * products/customers path. A blank cell is absent (today's default: 0, or NaN for Balance Due); a
 * non-blank cell that is not a number (or overflows Decimal(10,2)) fails the group with a reason
 * naming the column header as it was read. Negative values are legitimate on an invoice.
 */
export function readInvoiceMoney(invoiceRows: Row[]): InvoiceMoney {
  let bad: BadCell | null = null;
  const read = (row: Row, headers: string[], absent: number): number => {
    for (const header of headers) {
      const raw = row[header];
      if (raw == null || String(raw).trim() === "") continue;
      const text = String(raw).trim();
      // round 7: "10,50", "1.000,50", "1 000" and "10.505" are not plain numbers; they refuse, never post a wrong amount
      const r = PLAIN_MONEY.test(text)
        ? parseStrictMoneyCell(text, { allowNegative: true })
        : ({ ok: false, reason: "not a plain number" } as const);
      if (r.ok) return r.value;
      bad ??= { reason: `${header}: ${r.reason}`, row, column: header, value: text };
      return absent;
    }
    return absent;
  };
  const first = invoiceRows[0]!;
  const total = read(first, ["Total"], 0);
  const statedSubtotal = read(first, ["SubTotal", "Sub Total"], NaN);
  const discount = read(first, ["Entity Discount Amount", "Discount Amount"], 0);
  const shippingFee = read(first, ["Shipping Charge"], 0);
  const balanceDue = read(first, ["Balance Due", "Outstanding Amount"], NaN);
  const statedTax = read(first, ["Tax Amount"], NaN);
  let lineTax = 0;
  const lines: Map<Row, { unitPrice: number; discount: number; itemTotal: number | null }> =
    new Map();
  for (const row of invoiceRows) {
    // W-924: an absent Item Total (null) is not a stated 0.00; only the absent cell falls back to qty x price.
    const itemTotal = read(row, ["Item Total"], NaN);
    lineTax += read(row, ["Item Tax Amount"], 0);
    read(row, ["Discount Amount"], 0); // not a line value, but every row's cell must still be a plain number
    lines.set(row, {
      unitPrice: read(row, ["Item Price"], 0),
      discount: 0, // Discount Amount is invoice-level: applied once on the invoice, never on a line
      itemTotal: Number.isNaN(itemTotal) ? null : itemTotal,
    });
  }
  if (bad) return { ok: false, ...(bad as BadCell) };
  const taxAmount = Number.isNaN(statedTax) ? roundMoney(lineTax) : statedTax;
  // W-959: a stated 0.00 stays 0.00; only an absent cell falls back to the total before tax.
  const subtotal = Number.isNaN(statedSubtotal) ? roundMoney(total - taxAmount) : statedSubtotal;
  return { ok: true, total, subtotal, discount, shippingFee, taxAmount, balanceDue, lines };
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

const MONTH_NAMES = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];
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
  const iso =
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(
      v,
    );
  if (iso) return calendarDay(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(v);
  if (us) return calendarDay(Number(us[3]), Number(us[1]), Number(us[2]));
  const dmy = /^(\d{1,2}) ([A-Za-z]{3,9}) (\d{4})$/.exec(v);
  if (dmy) {
    const word = dmy[2]!.toLowerCase();
    const m = word.length === 3 ? MONTHS.indexOf(word) + 1 : MONTH_NAMES.indexOf(word) + 1;
    return m > 0 ? calendarDay(Number(dmy[3]), m, Number(dmy[1])) : null;
  }
  return null;
}

/**
 * W-2999: a date cell of the payments and expenses files. The invoice formats first; then a spreadsheet's day number
 * (46027 = 2026-01-05); then whatever the server reads, as before ("Sep 25, 2026", 9-25-2026), if its year is plausible.
 * Anything else is an Invalid Date, which the caller reports.
 */
export function parseImportTableDate(raw: string): Date {
  const v = raw.trim();
  // A cell with a time keeps it, as before: a repeat is looked for within a day of the stored moment.
  const known = v.includes(":") ? null : parseImportInvoiceDate(v);
  if (known) return known;
  if (/^\d+$/.test(v) && Number(v) >= 20_000 && Number(v) <= 80_000)
    return new Date(Date.UTC(1899, 11, 30 + Number(v)));
  const read = new Date(v);
  const year = read.getUTCFullYear();
  return year >= 1900 && year <= 2200 ? read : new Date(NaN);
}

/** A Quantity cell: a finite number above 0 with "." decimals ("1,200" thousands are read; "1,5", Infinity are not). */
export function parseImportQuantity(raw: string | null | undefined): number | null {
  const v = (raw ?? "").trim();
  if (!/^(\d+|\d{1,3}(,\d{3})+)(\.\d+)?$|^\.\d+$/.test(v)) return null;
  const n = Number(v.replace(/,/g, ""));
  return Number.isFinite(n) && n > 0 && n <= 9999999.999 ? n : null; // InvoiceItem.qty is Decimal(10,3)
}

// ---- the check -------------------------------------------------------------------------------------------------------

export type InvoiceProblemReason =
  | "STATUS_MISSING"
  | "STATUS_UNKNOWN"
  | "VALUE_DIFFERS"
  | "STATUS_PAYMENT_DISAGREE"
  | "BALANCE_OUT_OF_RANGE"
  | "TAX_OUT_OF_RANGE"
  | "LINES_EXCEED_TOTAL"
  | "LINES_DIFFER_SUBTOTAL"
  | "TOTAL_MISSING"
  | "QUANTITY_INVALID"
  | "DATE_INVALID"
  | "NUMBER_DIFFERENT_IDS"
  | "COLUMNS_NOT_READ"
  | "COLUMNS_REPEATED"
  | "ROW_TOO_LONG"
  | "LINE_TOO_LARGE"
  | "COLUMNS_DISAGREE"
  | "MONEY_INVALID"
  | "NEGATIVE_ADJUSTMENT"
  | "SUBTOTAL_EXCEEDS_TOTAL"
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
/** InvoiceItem.subtotal is Decimal(10,2). */
const MAX_LINE_SUBTOTAL = 99_999_999.99;
const REMEDY_STATUS =
  "Add an Invoice Status column, such as Paid, Open or Partially Paid, to every invoice, then upload the file again.";

const filled = (v: string | null | undefined): boolean => (v ?? "").trim() !== "";
const cellOf = (row: Row, key: string): string => String(row[key] ?? "").trim();

/** Every cell the importer reads from an invoice's FIRST row; a later row of the same invoice may not state another value. */
const INVOICE_LEVEL = [
  "Invoice Number",
  "Customer Name",
  "Company Name",
  "Invoice Date",
  "Due Date",
  "Payment Date",
  "Last Payment Date",
  "Invoice Status",
  "Total",
  "SubTotal",
  "Sub Total",
  "Entity Discount Amount",
  "Discount Amount",
  "Shipping Charge",
  "Tax Amount",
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
    const add = (n: number, column: string, reason: InvoiceProblemReason, value?: string) =>
      out.push({ invoice, row: n, column, reason, ...(value ? { value } : {}) });
    if (!money.ok) {
      // round 7: a money cell that is not a plain number refuses the file, naming the cell
      add(
        members.find((m) => m.row === money.row)?.n ?? firstN,
        money.column,
        "MONEY_INVALID",
        money.value,
      );
      continue;
    }
    if (money.taxAmount < 0 || money.taxAmount > Math.max(money.total, 0))
      add(
        firstN,
        filled(first["Tax Amount"]) ? "Tax Amount" : "Item Tax Amount",
        "TAX_OUT_OF_RANGE",
      );
    else if (money.subtotal < 0 && money.total > 0)
      add(
        firstN,
        filled(first["SubTotal"]) ? "SubTotal" : "Sub Total",
        "NEGATIVE_ADJUSTMENT",
        cellOf(first, filled(first["SubTotal"]) ? "SubTotal" : "Sub Total"),
      );
    // an invoice-level adjustment is never negative: it would widen the bound the lines are checked against
    if (money.shippingFee < 0)
      add(firstN, "Shipping Charge", "NEGATIVE_ADJUSTMENT", cellOf(first, "Shipping Charge"));
    if (money.discount < 0) {
      const col = filled(first["Entity Discount Amount"])
        ? "Entity Discount Amount"
        : "Discount Amount";
      add(firstN, col, "NEGATIVE_ADJUSTMENT", cellOf(first, col));
    }

    // P2 one invoice, one set of invoice-level values
    for (const m of members.slice(1)) {
      for (const k of INVOICE_LEVEL) {
        if (filled(m.row[k]) && cellOf(m.row, k) !== cellOf(first, k)) add(m.n, k, "VALUE_DIFFERS");
      }
    }
    // P6 dates: Invoice Date is required; every other date column, when filled, must be a real calendar day too
    if (!parseImportInvoiceDate(first["Invoice Date"]))
      add(firstN, "Invoice Date", "DATE_INVALID", cellOf(first, "Invoice Date"));
    for (const m of members) {
      for (const [col, kind] of Object.entries(INVOICE_COLUMN_PARSERS)) {
        if (kind !== "date" || col === "Invoice Date" || !filled(m.row[col])) continue;
        if (!parseImportInvoiceDate(m.row[col])) add(m.n, col, "DATE_INVALID", cellOf(m.row, col));
      }
    }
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
    const hasMoney = (r: Row) => filled(r["Item Price"]) || filled(r["Item Total"]);
    const beforeTax = money.total - money.taxAmount - money.shippingFee + money.discount;
    const statedSub = filled(first["SubTotal"]) || filled(first["Sub Total"]);
    const subCol = filled(first["SubTotal"]) ? "SubTotal" : "Sub Total";
    if (invoiceRows.length > 1 && !invoiceRows.every(hasMoney)) {
      // every row of a multi-row invoice must carry a line price we can read
      for (const m of members) if (!hasMoney(m.row)) add(m.n, "Item Price", "LINES_UNREADABLE");
    } else if (!invoiceRows.some(hasMoney)) {
      // a single, line-less row: its SubTotal, when stated, still has to fit under the Total
      if (statedSub && beforeTax + 0.01 < money.subtotal)
        add(firstN, subCol, "SUBTOTAL_EXCEEDS_TOTAL");
    } else {
      const subs = invoiceRows.map((r) => {
        const q = parseImportQuantity(r["Quantity"]) ?? 1;
        // Discount Amount is an invoice-level cell: the header formula below counts it once, so a line is valued without it here.
        const line = { ...money.lines.get(r)!, discount: 0 };
        return { subtotal: importLineSubtotal(q, line) };
      });
      subs.forEach((s, i) => {
        if (Math.abs(s.subtotal) > MAX_LINE_SUBTOTAL)
          add(members[i]!.n, "Item Total", "LINE_TOO_LARGE", String(s.subtotal));
      });
      const sum = sumInvoiceTotalsStrict(subs, { discountBase: "LEGACY_POST_TAX" }).subtotal;
      if (statedSub && Math.abs(sum - money.subtotal) > 0.01) {
        add(firstN, subCol, "LINES_DIFFER_SUBTOTAL");
      } else if (beforeTax + 0.01 < sum) {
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
  TAX_OUT_OF_RANGE: (p) =>
    `Invoice ${p.invoice} has a ${p.column} that is below 0 or above its Total`,
  LINES_EXCEED_TOTAL: (p) =>
    `Invoice ${p.invoice}'s lines add up to more than its Total, which must be the whole invoice's total repeated on each of its rows`,
  LINES_DIFFER_SUBTOTAL: (p) => `Invoice ${p.invoice}'s lines don't add up to its ${p.column}`,
  TOTAL_MISSING: (p) => `Invoice ${p.invoice} has no Total`,
  QUANTITY_INVALID: (p) =>
    `Invoice ${p.invoice} has the Quantity "${p.value}" on row ${p.row}, which isn't a number above zero`,
  LINES_UNREADABLE: (p) =>
    `Invoice ${p.invoice} has no line price we can read on row ${p.row} (every row of a multi-row invoice needs an Item Price or Item Total), so we can't check the lines add up to the total`,
  ROW_TOO_LONG: (p) =>
    `Row ${p.row} has more cells than the file has column names, so some of its values can't be read`,
  LINE_TOO_LARGE: (p) =>
    `Invoice ${p.invoice} has a line on row ${p.row} that works out to ${p.value}, which is larger than an invoice line can hold`,
  COLUMNS_REPEATED: (p) => `This file has the column ${p.column} more than once`,
  COLUMNS_NOT_READ: (p) => `This file has columns we don't read: ${p.column}`,
  COLUMNS_DISAGREE: (p) =>
    `Invoice ${p.invoice} gives two different answers on row ${p.row}: ${p.column} say ${p.value}`,
  MONEY_INVALID: (p) =>
    `Invoice ${p.invoice} has the amount "${p.value}" in ${p.column} on row ${p.row}, which isn't a plain number such as 1234.50 or 1,234.50`,
  NEGATIVE_ADJUSTMENT: (p) =>
    `Invoice ${p.invoice} has a negative ${p.column} ("${p.value}"), which can't be imported`,
  SUBTOTAL_EXCEEDS_TOTAL: (p) => `Invoice ${p.invoice}'s ${p.column} is more than its Total allows`,
  TOTAL_NEGATIVE: (p) =>
    `Invoice ${p.invoice} has a negative Total, and credits can't be imported here`,
  NUMBER_DIFFERENT_IDS: (p) =>
    `Invoice number ${p.invoice} appears with different ids, so we can't tell which invoice each row belongs to`,
  DATE_INVALID: (p) =>
    p.value
      ? `Invoice ${p.invoice} has the ${p.column} "${p.value}" on row ${p.row}, which isn't a date we can read`
      : `Invoice ${p.invoice} has no Invoice Date`,
};

const REMEDY: Record<InvoiceProblemReason, string> = {
  STATUS_MISSING: REMEDY_STATUS,
  STATUS_UNKNOWN: "Change it to one of those words, then upload the file again.",
  VALUE_DIFFERS: "Repeat the same value on every row of the invoice, then upload the file again.",
  STATUS_PAYMENT_DISAGREE: "Fix the status or the Balance Due, then upload the file again.",
  BALANCE_OUT_OF_RANGE: "Fix the Balance Due, then upload the file again.",
  TAX_OUT_OF_RANGE: "Fix the tax, then upload the file again.",
  LINES_EXCEED_TOTAL: "Put the whole invoice's total on each row, then upload the file again.",
  LINES_DIFFER_SUBTOTAL: "Fix the lines or the SubTotal, then upload the file again.",
  TOTAL_MISSING: "Add the invoice's Total, then upload the file again.",
  QUANTITY_INVALID: "Fix the Quantity (or leave it blank for 1), then upload the file again.",
  DATE_INVALID:
    "Use a date such as 2026-09-15, 09/15/2026 or 15 Sep 2026 for the Invoice Date, then upload the file again.",
  COLUMNS_NOT_READ: "Remove them and import again.",
  COLUMNS_REPEATED: "Keep one and import again.",
  ROW_TOO_LONG: "Remove the extra cells or name their columns, then upload the file again.",
  LINE_TOO_LARGE: "Fix the Quantity or the line price, then upload the file again.",
  COLUMNS_DISAGREE:
    "Make the two columns say the same thing on that row, then upload the file again.",
  MONEY_INVALID: "Write the amount as a plain number, such as 1234.50, then upload the file again.",
  NEGATIVE_ADJUSTMENT: "Remove the minus sign, then upload the file again.",
  SUBTOTAL_EXCEEDS_TOTAL: "Fix the SubTotal or the Total, then upload the file again.",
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

/** A header for the repeat check: BOM, zero-width and soft-hyphen marks dropped, NBSP as a space, then the normal matching. */
const repeatKey = (h: string): string =>
  normaliseHeader(h.replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, ""));

/** Every header name that appears more than once in the raw header row (after repeatKey), as the file spells its first copy. */
export function repeatedHeaders(headerRow: readonly string[]): string[] {
  const first = new Map<string, string>();
  const out: string[] = [];
  for (const h of headerRow) {
    const k = repeatKey(h);
    if (k === "") continue;
    const seen = first.get(k);
    if (seen === undefined) first.set(k, h.trim());
    else if (!out.includes(seen)) out.push(seen);
  }
  return out;
}

export interface InvoiceFileRefusal {
  message: string;
  problems: InvoiceProblem[];
}

/**
 * The file as the writer must read it (payment headers under their canonical names) and its refusal: null when it is
 * safe to post, otherwise the message naming the first problem and up to 20 problems. The writer uses `rows` only.
 */
export function checkInvoiceFile(
  rawRows: readonly Row[],
  /** The file's raw header row. The keyed rows keep only the last of a repeated name, so the repeat is judged here. */
  headerRow: readonly string[] = [],
  /** 1-based data rows that carry a non-blank cell beyond the header's last column. */
  overlongRows: readonly number[] = [],
): {
  rows: Row[];
  refusal: InvoiceFileRefusal | null;
} {
  if (overlongRows.length > 0) {
    const problems: InvoiceProblem[] = overlongRows.map((row) => ({
      invoice: "",
      row,
      column: "",
      reason: "ROW_TOO_LONG",
    }));
    return {
      rows: [...rawRows],
      refusal: {
        message: `Nothing was imported. ${SENTENCE.ROW_TOO_LONG(problems[0]!)}. ${REMEDY.ROW_TOO_LONG}`,
        problems: problems.slice(0, MAX_PROBLEMS),
      },
    };
  }
  const repeated = repeatedHeaders(headerRow);
  if (repeated.length > 0) {
    const problems: InvoiceProblem[] = repeated.map((column) => ({
      invoice: "",
      row: 0,
      column,
      reason: "COLUMNS_REPEATED",
    }));
    const message = `This file has the column ${repeated.join(", ")} more than once. Keep one and import again.`;
    return { rows: [...rawRows], refusal: { message, problems: problems.slice(0, MAX_PROBLEMS) } };
  }
  const { rows, notRead, conflicts } = normaliseInvoiceRows(rawRows);
  if (notRead.length > 0) {
    // an unread column refuses the file on its own: nothing else about the rows is judged
    const problems: InvoiceProblem[] = notRead.map((column) => ({
      invoice: "",
      row: 0,
      column,
      reason: "COLUMNS_NOT_READ",
    }));
    const message = `This file has columns we don't read: ${notRead.join(", ")}. Remove them and import again.`;
    return { rows, refusal: { message, problems: problems.slice(0, MAX_PROBLEMS) } };
  }
  const all: InvoiceProblem[] = conflicts.map((c) => ({
    invoice: invoiceGroupId(rows[c.row - 1]!),
    row: c.row,
    column: `${c.columns[0]} and ${c.columns[1]}`,
    reason: "COLUMNS_DISAGREE" as const,
    value: `"${c.values[0]}" and "${c.values[1]}"`,
  }));
  all.push(...findInvoiceProblems(rows));
  if (all.length === 0) return { rows, refusal: null };
  return {
    rows,
    refusal: { message: invoiceFileMessage(all), problems: all.slice(0, MAX_PROBLEMS) },
  };
}
