import { fromCents, roundMoney } from "@routeflow/pricing";
import { normaliseDocNumber } from "../adapters/sign-class";
import { normalizeCustomerName } from "../bind/customer-score";
import { parseLegacyCsv, type CsvEvent } from "../parse/parse-legacy-csv";
import { FILE_ENCODING_MESSAGE, readWithEncodingFallback } from "../parse/decode-bytes";
import { LegacyParseError } from "../parse/legacy-issue";
import {
  afterStartDateMessage,
  BLANK_DOCUMENT_NUMBER_MESSAGE,
  EMPTY_FILE_MESSAGE,
} from "../parse/staff-wording";
import { dateOrderQuestion, parseDate, type DateOrder } from "../parse/parse-date";
import { parseMoney } from "../parse/parse-money";
import { signedCents } from "./open-items-reconcile";
import { STAGE_ISSUE_CODES, type StageIssueInput } from "../stage/stage-types";

/** IF-3a: the issue codes the open-items profile and its stage add. Free text in the table, a closed list here. */
export const OPEN_ITEM_ISSUE_CODES = {
  BAD_MONEY: "BAD_MONEY",
  BAD_DATE: "BAD_DATE",
  BLANK_CUSTOMER: "BLANK_CUSTOMER",
  BLANK_DOCUMENT_NUMBER: "BLANK_DOCUMENT_NUMBER",
  /** A blank due date: stored blank, never invented. */
  BLANK_DUE_DATE: "BLANK_DUE_DATE",
  AFTER_CUTOVER: "AFTER_CUTOVER",
  /** One document number twice in one file: both rows held. */
  OPEN_ITEM_DUPLICATE: "OPEN_ITEM_DUPLICATE",
  /** No business customer carries this name: staged unbound, never created. */
  UNKNOWN_CUSTOMER: "UNKNOWN_CUSTOMER",
  /** One live customer has exactly this name: staged unbound until a person confirms the binding. */
  CANDIDATE_EXACT: "CANDIDATE_EXACT",
  /** A report's own Total row did not equal the rows it totals: the Total is a checksum, never data. */
  OPEN_ITEM_TOTAL_MISMATCH: "OPEN_ITEM_TOTAL_MISMATCH",
  /** A Total row whose section holds no rows to check it against: skipped, never an error. */
  OPEN_ITEM_TOTAL_UNMATCHED: "OPEN_ITEM_TOTAL_UNMATCHED",
  /** A payment (a negative balance) with a blank Num: held, never keyed; staff type a reference to release it. */
  OPEN_ITEM_UNNUMBERED_PAYMENT: "OPEN_ITEM_UNNUMBERED_PAYMENT",
  /** A re-upload changed a staged item: the new content replaces it. */
  OPEN_ITEM_CHANGED: "OPEN_ITEM_CHANGED",
  /** The document's key or transaction id is already staged by another import: held. */
  OPEN_ITEM_KEY_TAKEN: "OPEN_ITEM_KEY_TAKEN",
} as const;

export interface OpenItem {
  customer: string;
  number: string;
  /** `yyyy-mm-dd`, the calendar day the file wrote (never shifted by a zone). */
  docDate: string;
  dueDate: string | null;
  /** Signed: above zero an open invoice, below zero an unapplied credit. */
  balance: number;
  original: number | null;
  txnId: string | null;
  recordNo: number;
  physicalLine: number;
}

/** A source amount for the reconcile: every non-zero balance the file states, held rows included. */
export interface SourceAmount {
  customer: string;
  balance: number;
}

export interface OpenItemsRead {
  items: OpenItem[];
  issues: StageIssueInput[];
  zeroSkipped: number;
  sourceRows: SourceAmount[];
}

const COLUMNS = {
  customer: ["customer", "customer name", "name"],
  number: ["number", "num", "invoice number", "document number", "no."],
  date: ["date", "invoice date", "document date", "txn date"],
  due: ["due date", "due"],
  balance: ["open balance", "balance", "amount due", "open amount"],
  original: ["original amount", "amount", "total"],
  txnId: ["transaction id", "txn id"],
} as const;
const REQUIRED = ["customer", "number", "date", "due", "balance"] as const;
/** The column names a person reads in the report, by key. */
const COLUMN_LABELS: Record<(typeof REQUIRED)[number], string> = {
  customer: "Customer",
  number: "Number",
  date: "Date",
  due: "Due Date",
  balance: "Open Balance",
};

/** The one declared order of an open-items file. */
export const OPEN_ITEMS_DATE_ORDER: DateOrder = "MDY";

/** m/d/yyyy or yyyy-mm-dd as the calendar day written (month first, declared); anything else is null. */
export function readCalendarDay(
  raw: string,
  order: DateOrder = OPEN_ITEMS_DATE_ORDER,
): string | null {
  const r = parseDate(raw, order);
  return r.ok ? r.iso : null;
}

/**
 * IF-3a: the "open items" profile. One record per open invoice (positive balance) or unapplied credit (negative), read
 * strictly: money through `parseMoney` (10.005 is refused, never rounded), dates as the day written, a document number
 * twice in one file holds both rows. A 0.00 balance is counted and skipped. Pure: nothing is written here.
 */
export async function readOpenItems(
  bytes: Buffer,
  opts: { cutoverDate: string; dateOrder?: DateOrder },
): Promise<OpenItemsRead> {
  const out: OpenItemsRead = { items: [], issues: [], zeroSkipped: 0, sourceRows: [] };
  let col: Record<keyof typeof COLUMNS, number> | null = null;
  const read: OpenItem[] = [];
  const order = opts.dateOrder ?? OPEN_ITEMS_DATE_ORDER;
  const dateCells: string[] = [];
  // S1: the file's own rows summed in whole cents, per open section (a customer and each Parent: of it) and overall, for a
  // report's Total rows to be checked against. A section closes when its Total row is read.
  const sections = new Map<string, { cents: number; rows: number }>();
  let sumAll = 0;
  let anyRow = false;
  const unnumbered = new Map<string, number>();
  const err = (
    severity: "ERROR" | "WARNING",
    code: string,
    message: string,
    at: { recordNo: number; physicalLine: number },
    sourceDocKey?: string,
  ) =>
    out.issues.push({ severity, code, message, ...at, ...(sourceDocKey ? { sourceDocKey } : {}) });

  const decoded = await readWithEncodingFallback(
    async () => bytes,
    async (source, encoding) => {
      const events: CsvEvent[] = [];
      for await (const ev of parseLegacyCsv(source, { encoding })) events.push(ev);
      return events;
    },
  );
  out.issues.push(...decoded.issues);
  if (decoded.encoding === "windows-1252") {
    out.issues.push({
      severity: "WARNING",
      code: STAGE_ISSUE_CODES.FILE_ENCODING,
      message: FILE_ENCODING_MESSAGE,
      recordNo: null,
      physicalLine: null,
    });
  }

  for (const ev of decoded.value) {
    if (ev.type === "issue") {
      out.issues.push(ev.issue);
    } else if (ev.type === "header") {
      const lower = ev.headers.map((h) => h.toLowerCase());
      const found = Object.fromEntries(
        Object.entries(COLUMNS).map(([k, names]) => [
          k,
          lower.findIndex((h) => (names as readonly string[]).includes(h)),
        ]),
      ) as Record<keyof typeof COLUMNS, number>;
      const missing = REQUIRED.filter((k) => found[k] < 0);
      if (missing.length > 0) {
        throw new LegacyParseError(
          "UNKNOWN_SHAPE",
          `This report needs the columns Customer, Number, Date, Due Date and Open Balance. Missing: ${missing.map((k) => COLUMN_LABELS[k]).join(", ")}.`,
          1,
        );
      }
      col = found;
    } else if (col) {
      const at = { recordNo: ev.recordNo, physicalLine: ev.physicalLine };
      const cell = (k: keyof typeof COLUMNS) =>
        col![k] >= 0 ? (ev.cells[col![k]] ?? "").trim() : "";
      dateCells.push(cell("date"), cell("due"));
      const customer = cell("customer");
      const number = cell("number");
      const bal = parseMoney(cell("balance"));
      // S1: a Total row is exactly "Total <X>" (X a section opened by a row above and not yet closed) or "Total" after rows,
      // with no number, no date and no transaction id. Anything else is data, as on master. It is a checksum, never source.
      const label = /^total(?:\s+(.*\S))?$/i.exec(customer);
      const segs = (name: string) => name.split(":").map((x) => normalizeCustomerName(x));
      const sectionKey = label?.[1] ? segs(label[1]).join(":") : null;
      const isTotal =
        !!label &&
        !number &&
        cell("date") === "" &&
        cell("txnId") === "" &&
        (sectionKey === null ? anyRow : sections.has(sectionKey));
      if (isTotal) {
        const stated = cell("balance") === "" ? null : bal;
        const open =
          sectionKey === null ? { cents: sumAll, rows: anyRow ? 1 : 0 } : sections.get(sectionKey)!;
        if (stated === null) {
          // a Total with no figure checks nothing
        } else if (!stated.ok) {
          err(
            "ERROR",
            OPEN_ITEM_ISSUE_CODES.OPEN_ITEM_TOTAL_MISMATCH,
            `The ${customer} row could not be read as a total (${stated.reason}).`,
            at,
          );
        } else if (open.rows === 0 && stated.value !== 0) {
          err(
            "WARNING",
            OPEN_ITEM_ISSUE_CODES.OPEN_ITEM_TOTAL_UNMATCHED,
            `The ${customer} row could not be checked: no rows of the file belong to it.`,
            at,
          );
        } else if (signedCents(stated.value) !== open.cents) {
          err(
            "ERROR",
            OPEN_ITEM_ISSUE_CODES.OPEN_ITEM_TOTAL_MISMATCH,
            `The ${customer} row says ${roundMoney(stated.value).toFixed(2)}, but the rows above it add up to ${roundMoney(fromCents(open.cents)).toFixed(2)}. The file may be missing rows or damaged.`,
            at,
          );
        }
        if (sectionKey === null) {
          sumAll = 0;
          anyRow = false;
        } else sections.delete(sectionKey);
        continue;
      }
      // R-793 F1: a non-zero balance is money the file states, so the source side counts it before any hold below.
      const cs = customer ? segs(customer) : [];
      const hasMoney = bal.ok && bal.value !== 0;
      if (hasMoney) out.sourceRows.push({ customer, balance: bal.value });
      if (customer || hasMoney) anyRow = true;
      if (hasMoney) sumAll += signedCents(bal.value);
      for (let n = 1; n <= cs.length; n++) {
        const k = cs.slice(0, n).join(":");
        const e = sections.get(k) ?? { cents: 0, rows: 0 };
        if (hasMoney) {
          e.cents += signedCents(bal.value);
          e.rows += 1;
        }
        sections.set(k, e);
      }
      if (!number && customer && bal.ok && bal.value < 0) {
        // S2: an unapplied payment with a blank Num never gets an invented key. It is held as an issue row; the key names the
        // occurrence, so two same-day same-amount payments are two rows and are never merged.
        const dateCell = cell("date");
        // the key reads the calendar day (ISO), so 03/25/2026 and 3/25/2026 are one group; the ordinal counts the group
        const day = readCalendarDay(dateCell, order) ?? `unread:${dateCell}`;
        const same = `${normalizeCustomerName(customer)}|${day}|${signedCents(bal.value)}`;
        const n = (unnumbered.get(same) ?? 0) + 1;
        unnumbered.set(same, n);
        err(
          "ERROR",
          OPEN_ITEM_ISSUE_CODES.OPEN_ITEM_UNNUMBERED_PAYMENT,
          `This payment of ${roundMoney(-bal.value).toFixed(2)} from ${customer} dated ${dateCell || "(no date)"} has no reference number, so it is held. Give it a reference number in your accounting software and upload the file again.`,
          at,
          `unnumbered:${same}|${n}`,
        );
        continue;
      }
      if (!number) {
        err(
          "ERROR",
          OPEN_ITEM_ISSUE_CODES.BLANK_DOCUMENT_NUMBER,
          BLANK_DOCUMENT_NUMBER_MESSAGE,
          at,
        );
        continue;
      }
      if (!customer) {
        err(
          "ERROR",
          OPEN_ITEM_ISSUE_CODES.BLANK_CUSTOMER,
          `Document ${number} names no customer.`,
          at,
          number,
        );
        continue;
      }
      if (!bal.ok) {
        err(
          "ERROR",
          OPEN_ITEM_ISSUE_CODES.BAD_MONEY,
          `The open balance of document ${number} could not be read (${bal.reason}).`,
          at,
          number,
        );
        continue;
      }
      const origRaw = cell("original");
      const orig = origRaw === "" ? null : parseMoney(origRaw);
      if (orig && !orig.ok) {
        err(
          "ERROR",
          OPEN_ITEM_ISSUE_CODES.BAD_MONEY,
          `The original amount of document ${number} could not be read (${orig.reason}).`,
          at,
          number,
        );
        continue;
      }
      if (bal.value === 0) {
        out.zeroSkipped += 1;
        continue;
      }
      const docDate = readCalendarDay(cell("date"), order);
      if (!docDate) {
        err(
          "ERROR",
          OPEN_ITEM_ISSUE_CODES.BAD_DATE,
          `The date of document ${number} could not be read.`,
          at,
          number,
        );
        continue;
      }
      if (docDate > opts.cutoverDate) {
        err(
          "ERROR",
          OPEN_ITEM_ISSUE_CODES.AFTER_CUTOVER,
          afterStartDateMessage(docDate, opts.cutoverDate),
          at,
          number,
        );
        continue;
      }
      const dueRaw = cell("due");
      const dueDate = dueRaw === "" ? null : readCalendarDay(dueRaw, order);
      if (dueRaw !== "" && !dueDate) {
        err(
          "ERROR",
          OPEN_ITEM_ISSUE_CODES.BAD_DATE,
          `The due date of document ${number} could not be read.`,
          at,
          number,
        );
        continue;
      }
      if (dueDate === null) {
        err(
          "WARNING",
          OPEN_ITEM_ISSUE_CODES.BLANK_DUE_DATE,
          `Document ${number} has no due date; it stays blank.`,
          at,
          number,
        );
      }
      read.push({
        customer,
        number,
        docDate,
        dueDate,
        balance: bal.value,
        original: orig && orig.ok ? orig.value : null,
        txnId: cell("txnId") || null,
        ...at,
      });
    }
  }
  if (!col) throw new LegacyParseError("EMPTY_FILE", EMPTY_FILE_MESSAGE);
  const question = dateOrderQuestion(OPEN_ITEMS_DATE_ORDER, dateCells, opts.dateOrder);
  if (question) throw new LegacyParseError(question.code, question.message);

  // C7: one document number is one document per sign and customer. A debit and a credit under one customer are two rows.
  // One number under two customers holds every row of that number. Under one customer, a sign that repeats holds only its
  // own repeated rows; the other sign still reads.
  const seen = new Map<string, OpenItem[]>();
  for (const i of read) {
    const k = normaliseDocNumber(i.number);
    seen.set(k, [...(seen.get(k) ?? []), i]);
  }
  const duplicate = (i: OpenItem, message: string) =>
    err("ERROR", OPEN_ITEM_ISSUE_CODES.OPEN_ITEM_DUPLICATE, message, i, i.number);
  for (const group of seen.values()) {
    if (group.length === 1) {
      out.items.push(group[0]!);
      continue;
    }
    const names = new Map<string, string>();
    for (const i of group) {
      const k = normalizeCustomerName(i.customer);
      if (!names.has(k)) names.set(k, i.customer);
    }
    if (names.size > 1) {
      const all = [...names.values()].join(" and ");
      for (const i of group) {
        duplicate(
          i,
          `Document ${i.number} appears under more than one customer (${all}). None of them was staged.`,
        );
      }
      continue;
    }
    for (const sign of [(i: OpenItem) => i.balance > 0, (i: OpenItem) => i.balance < 0]) {
      const same = group.filter(sign);
      if (same.length === 1) out.items.push(same[0]!);
      else
        for (const i of same) {
          duplicate(
            i,
            `Document ${i.number} appears ${same.length} times in this file. None of them was staged.`,
          );
        }
    }
  }
  out.items.sort((a, b) => a.physicalLine - b.physicalLine);
  return out;
}
