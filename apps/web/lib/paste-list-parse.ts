import { splitCsvChecked } from "./parse-products-csv";

/**
 * W-2475: the text pasted into the order composer's "Paste list" becomes (code, quantity) rows. Pure.
 *
 * A row is exactly two cells: a SKU or barcode, then a whole-number quantity. Cells split on a tab, else a comma
 * (quote-aware, via `splitCsvChecked`), else a semicolon, else the last run of spaces. A quantity is never coerced or
 * clamped: `parseAddQty` turns junk into 1 and 10000 into 9999, which on a paste would book a figure nobody typed.
 */

/** A paste longer than this is refused whole (the caller says to paste the rest as a second list). */
export const PASTE_LIST_MAX_ROWS = 200;

export type PasteRowError =
  | "no-qty" // the row has a code and no quantity
  | "bad-qty" // the quantity is not a whole number in range
  | "shape" // more than one code and one quantity on the line
  | "spreadsheet-code"; // a spreadsheet turned the code into scientific notation (1.23E+11)

export interface PastedRow {
  /** 1-based line of the pasted text, blank lines included. */
  line: number;
  code: string;
  qty: number;
}

export interface PastedRowError {
  line: number;
  raw: string;
  reason: PasteRowError;
}

export type PasteParse =
  | { tooMany: true; count: number }
  | { tooMany: false; rows: PastedRow[]; errors: PastedRowError[] };

const HEADER_QTY =
  /^(qty|quantity|qnty|count|units?|pcs|pieces|cases|boxes|amount|order qty|ordered)$/i;
const SCIENTIFIC = /^\d+(\.\d+)?e[+-]?\d+$/i;

function cellsOf(line: string): string[] {
  if (line.includes("\t")) {
    const cells = line.split("\t").map((c) => c.trim());
    // a spreadsheet row can end in an empty cell: it is no third cell
    while (cells.length > 2 && cells[cells.length - 1] === "") cells.pop();
    return cells;
  }
  if (line.includes(",")) return (splitCsvChecked(line).rows[0] ?? [""]).map((c) => c.trim());
  if (line.includes(";")) return line.split(";").map((c) => c.trim());
  const t = line.trim();
  const at = t.search(/\s+\S*$/);
  return at === -1 ? [t] : [t.slice(0, at).trim(), t.slice(at).trim()];
}

export function parsePasteList(text: string, maxQty: number): PasteParse {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: PastedRow[] = [];
  const errors: PastedRowError[] = [];
  let seen = 0;
  let headerChecked = false;
  const lines = src.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].replace(/\r$/, "");
    if (raw.trim() === "") continue;
    const cells = cellsOf(raw);
    if (!headerChecked) {
      headerChecked = true;
      if (cells.length === 2 && HEADER_QTY.test(cells[1])) continue; // one header row, never counted
    }
    seen++;
    if (seen > PASTE_LIST_MAX_ROWS) return { tooMany: true, count: countRows(lines) };
    const line = i + 1;
    if (cells.length > 2) {
      errors.push({ line, raw, reason: "shape" });
      continue;
    }
    const [code, qtyText = ""] = cells;
    if (code === "") {
      errors.push({ line, raw, reason: "shape" });
    } else if (SCIENTIFIC.test(code)) {
      errors.push({ line, raw, reason: "spreadsheet-code" });
    } else if (qtyText === "") {
      errors.push({ line, raw, reason: "no-qty" });
    } else if (!/^\d+$/.test(qtyText) || Number(qtyText) < 1 || Number(qtyText) > maxQty) {
      errors.push({ line, raw, reason: "bad-qty" });
    } else {
      rows.push({ line, code, qty: Number(qtyText) });
    }
  }
  return { tooMany: false, rows, errors };
}

/** The data rows of a paste (blank lines and one header row skipped), for the "too many" refusal. */
function countRows(lines: string[]): number {
  const filled = lines.filter((l) => l.replace(/\r$/, "").trim() !== "");
  const first = filled[0] === undefined ? null : cellsOf(filled[0].replace(/\r$/, ""));
  return filled.length - (first && first.length === 2 && HEADER_QTY.test(first[1]) ? 1 : 0);
}
