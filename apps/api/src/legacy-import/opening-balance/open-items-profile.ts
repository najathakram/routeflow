import { normaliseDocNumber } from "../adapters/sign-class";
import { parseLegacyCsv, type CsvEvent } from "../parse/parse-legacy-csv";
import { FILE_ENCODING_MESSAGE, readWithEncodingFallback } from "../parse/decode-bytes";
import { LegacyParseError } from "../parse/legacy-issue";
import { dateOrderQuestion, parseDate, type DateOrder } from "../parse/parse-date";
import { parseMoney } from "../parse/parse-money";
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
          `An open-items file needs the columns Customer, Number, Date, Due Date and Open Balance (missing: ${missing.join(", ")}).`,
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
      // R-793 F1: a non-zero balance is money the file states, so the source side counts it before any hold below.
      if (bal.ok && bal.value !== 0) out.sourceRows.push({ customer, balance: bal.value });
      if (!number) {
        err(
          "ERROR",
          OPEN_ITEM_ISSUE_CODES.BLANK_DOCUMENT_NUMBER,
          "The row names no document number.",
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
          `Document ${number} is dated ${docDate}, after the cutover day ${opts.cutoverDate}, so it was not staged.`,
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
  if (!col) throw new LegacyParseError("EMPTY_FILE", "The file has no header row.");
  const question = dateOrderQuestion(OPEN_ITEMS_DATE_ORDER, dateCells, opts.dateOrder);
  if (question) throw new LegacyParseError(question.code, question.message);

  const seen = new Map<string, OpenItem[]>();
  for (const i of read) {
    const k = normaliseDocNumber(i.number);
    seen.set(k, [...(seen.get(k) ?? []), i]);
  }
  for (const group of seen.values()) {
    if (group.length === 1) {
      out.items.push(group[0]!);
      continue;
    }
    for (const i of group) {
      err(
        "ERROR",
        OPEN_ITEM_ISSUE_CODES.OPEN_ITEM_DUPLICATE,
        `Document ${i.number} appears ${group.length} times in this file. None of them was staged.`,
        i,
        i.number,
      );
    }
  }
  out.items.sort((a, b) => a.physicalLine - b.physicalLine);
  return out;
}
