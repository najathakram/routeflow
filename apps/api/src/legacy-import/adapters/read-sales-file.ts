import { parseLegacyCsv } from "../parse/parse-legacy-csv";
import type { DecodeOptions, LegacySource } from "../parse/decode-stream";
import {
  DATE_ORDER_ASK,
  DATE_ORDER_CONFLICT_MESSAGE,
  dateOrderQuestion,
  type DateOrder,
} from "../parse/parse-date";
import { assertAdapter } from "./adapter-types";
import { LegacyParseError, type LegacyIssue, type LegacyIssueCode } from "../parse/legacy-issue";
import { EMPTY_FILE_MESSAGE, NOTHING_SAVED_MESSAGE } from "../parse/staff-wording";
import {
  defaultAdapterRegistry,
  type AdapterRegistry,
  type SourceAdapter,
} from "./adapter-registry";
import type { CanonicalLine } from "./canonical";
import { groupDocuments, type DroppedRow, type GroupedDocument } from "./group-documents";

export interface SalesFileResult {
  adapterKey: string;
  adapterVersion: number;
  linksKnown: boolean;
  headers: string[];
  lineCount: number;
  documents: GroupedDocument[];
  /**
   * True when an ERROR row cannot be tied to any document (no document number, or a dropped row
   * with a blank first cell): the file's documents cannot be trusted, so `documents` is empty.
   */
  blocked: boolean;
  blockReasons: LegacyIssueCode[];
  issues: LegacyIssue[];
}

/** The one sentence a blocked file shows: a date-order block says so, not "a row names no document". */
export function fileBlockedMessage(reasons: readonly LegacyIssueCode[]): string {
  if (reasons.includes("DATE_ORDER_CONFLICT")) {
    return `${DATE_ORDER_CONFLICT_MESSAGE} ${NOTHING_SAVED_MESSAGE}`;
  }
  if (reasons.includes("DATE_ORDER")) return `${DATE_ORDER_ASK} ${NOTHING_SAVED_MESSAGE}`;
  return `A row names no document (${reasons.join(", ")}), so nothing of this file was stored.`;
}

function droppedRowOf(i: LegacyIssue): DroppedRow | null {
  if ((i.code === "ROW_SHORT" || i.code === "ROW_LONG") && i.sourceDocKey) {
    return { docNumber: i.sourceDocKey, code: i.code };
  }
  return null;
}

/**
 * Glue for one sales-lines file: decode, parse, resolve the adapter from the header (refusing an
 * unknown one before any row is adapted), adapt every record, group into documents. A row the
 * parser dropped holds its document; one that names no document blocks the whole file. Pure: it
 * stages and writes nothing. The caller owns persistence (a later PR).
 */
export async function readSalesFile(
  source: LegacySource,
  opts: Pick<DecodeOptions, "encoding"> & {
    registry?: AdapterRegistry;
    /** The order a staff member chose for this run; without it an undecidable file is asked about. */
    dateOrder?: DateOrder;
  } = {},
): Promise<SalesFileResult> {
  const registry = opts.registry ?? defaultAdapterRegistry;
  const issues: LegacyIssue[] = [];
  const lines: CanonicalLine[] = [];
  let adapter: SourceAdapter | null = null;
  let headers: string[] = [];
  const dateCells: string[] = [];

  for await (const ev of parseLegacyCsv(source, { encoding: opts.encoding })) {
    if (ev.type === "issue") {
      issues.push(ev.issue);
    } else if (ev.type === "header") {
      const resolved = registry.resolve(ev.headers);
      if (!resolved.ok) throw new LegacyParseError("UNKNOWN_SHAPE", resolved.message, 1);
      assertAdapter(resolved.adapter);
      adapter = resolved.adapter;
      headers = ev.headers;
    } else if (adapter) {
      dateCells.push(ev.cells[adapter.dateColumn] ?? "");
      const { line } = adapter.adaptRecord({
        headers,
        cells: ev.cells,
        recordNo: ev.recordNo,
        physicalLine: ev.physicalLine,
        dateOrder: opts.dateOrder,
      });
      if (line) lines.push(line);
    }
  }
  if (!adapter) throw new LegacyParseError("EMPTY_FILE", EMPTY_FILE_MESSAGE);

  const question = dateOrderQuestion(adapter.dateOrder, dateCells, opts.dateOrder);
  if (question) {
    issues.push({
      severity: "ERROR",
      code: question.code,
      message: question.message,
      recordNo: null,
      physicalLine: null,
    });
  }

  const dropped = issues.map(droppedRowOf).filter((d): d is DroppedRow => d !== null);
  const grouped = groupDocuments(lines, { dropped });
  const all = [...issues, ...grouped.issues];

  const blockReasons = [
    ...new Set(
      all
        .filter(
          (i) =>
            i.severity === "ERROR" &&
            (i.code === "DATE_ORDER" ||
              i.code === "DATE_ORDER_CONFLICT" ||
              i.code === "BLANK_DOCUMENT_NUMBER" ||
              ((i.code === "ROW_SHORT" || i.code === "ROW_LONG") && !i.sourceDocKey)),
        )
        .map((i) => i.code),
    ),
  ];
  const blocked = blockReasons.length > 0;

  return {
    adapterKey: adapter.key,
    adapterVersion: adapter.version,
    linksKnown: adapter.linksKnown,
    headers,
    lineCount: lines.length,
    documents: blocked ? [] : grouped.documents,
    blocked,
    blockReasons,
    issues: all,
  };
}
