import type { MigrationSource } from "@prisma/client";
import type { LegacyIssue } from "../parse/legacy-issue";
import type { GroupedDocument } from "../adapters/group-documents";
import type { LegacySalesDocumentKindValue } from "@routeflow/types";

/** Issue codes the staging writer adds on top of the parser's and the grouper's. Free text in the table, a closed list here. */
export const STAGE_ISSUE_CODES = {
  /** The file as a whole was refused: unknown layout, bad encoding, bad CSV, empty. */
  FILE_REFUSED: "FILE_REFUSED",
  /** SA-1343 (f): the file is not UTF-8 and was read once as windows-1252. A warning, so staff can see it. */
  FILE_ENCODING: "FILE_ENCODING",
  /** A row names no document, so the file's documents cannot be trusted and none was stored. */
  FILE_BLOCKED: "FILE_BLOCKED",
  /** A document whose key, customer or date is not final (SA-1338 guard 2): never stored. */
  DOCUMENT_NOT_STORABLE: "DOCUMENT_NOT_STORABLE",
  /** T11: the document is dated after the batch's cutover date. Held, not stored. */
  AFTER_CUTOVER: "AFTER_CUTOVER",
  /** T16: the same key is already staged with other content. Held with a diff; the staged row is never changed. */
  DOCUMENT_CHANGED: "DOCUMENT_CHANGED",
  /** T16: the same key and the same content is already staged. Not stored again. */
  DUPLICATE_DOCUMENT: "DUPLICATE_DOCUMENT",
  /** T16: two documents of one batch carry one key with different content. Both held, neither stored. */
  DUPLICATE_KEY_CONFLICT: "DUPLICATE_KEY_CONFLICT",
  /** T51: a linked document matched a staged one but its ids, date, customer or total disagree. Held, never overwritten. */
  LINKED_MATCH_CONFLICT: "LINKED_MATCH_CONFLICT",
  /** SA-1346 (M2): a linked file matched a document staged in another import. Nothing of that import is touched. */
  LINKED_MATCH_IN_OTHER_BATCH: "LINKED_MATCH_IN_OTHER_BATCH",
  /** R-402 m4: the document's lines add up past what the Decimal(12,2) total column holds. Held, never inserted. */
  DOCUMENT_TOTAL_OUT_OF_RANGE: "DOCUMENT_TOTAL_OUT_OF_RANGE",
  /** SA-1346 (M1): two imports staged the same key at once and the retry hit it again. The file failed, nothing of it is stored. */
  DOCUMENT_STAGED_CONCURRENTLY: "DOCUMENT_STAGED_CONCURRENTLY",
  /** IF-3a never-twice rule 1: the document was already brought in as an open item (same key, or another source's). */
  OPENING_ITEM_MATCH: "OPENING_ITEM_MATCH",
} as const;
export type StageIssueCode = (typeof STAGE_ISSUE_CODES)[keyof typeof STAGE_ISSUE_CODES];

/** A grouped document as the writer takes it: the grouper's output plus what only a linked source can add. */
export interface StageDocument extends GroupedDocument {
  /** A linked load's transaction id (SA-1295 A1 C6). Absent on the file branch. */
  sourceTxn?: { space: "qbd" | "qbo"; id: string };
  /** A linked load can name the real kind (CREDIT_MEMO ...); the file branch leaves it to the sign class. */
  typedKind?: LegacySalesDocumentKindValue;
}

export interface StageIssueInput extends Omit<LegacyIssue, "code"> {
  code: string;
}

export interface StageFileInput {
  tenantId: string;
  batchId: string;
  fileId: string;
  /** The batch's cutover date (`yyyy-mm-dd`), or null: documents dated after it are held. */
  cutoverDate: string | null;
  documents: readonly StageDocument[];
  issues: readonly StageIssueInput[];
  /** W-1437 PR-9: the source the file is staged under and whether its adapter carries transaction links; both required (L-384). */
  source: MigrationSource;
  linksKnown: boolean;
  /**
   * SA-1343 (g): true for the real job. Every writer transaction then touches the batch (`updatedAt`, the heartbeat) and
   * checks in the same statement that it is still PARSING; if not it throws `BatchNotParsingError` and writes nothing.
   */
  heartbeat?: boolean;
}

/** The batch was removed (or finished) while its job was still writing: the job stops, quietly. */
export class BatchNotParsingError extends Error {
  constructor(readonly batchId: string) {
    super(`legacy-import batch ${batchId} is no longer parsing`);
    this.name = "BatchNotParsingError";
  }
}

export interface StageFileOutcome {
  stored: number;
  lines: number;
  /** Documents already staged with the same content (not stored again). */
  duplicates: number;
  /** Documents held (an issue row says why): the grouper's holds plus the writer's. */
  held: number;
  /** Fills of `sourceTxnSpace` / `sourceTxnId` on a matched staged document (linked load). */
  matched: number;
  /** SA-1346 (M1): the file as a whole failed (a coded issue says why) and nothing of it is stored. */
  failed?: true;
}

export interface FileSummary {
  fileId: string;
  fileName: string;
  parseStatus: string;
  /** The calendar years the file's documents are dated in, ascending. */
  years: number[];
  documents: number;
  /** Sum of the file's own line totals, in cents-exact dollars. */
  total: number;
  recordCount: number;
}
