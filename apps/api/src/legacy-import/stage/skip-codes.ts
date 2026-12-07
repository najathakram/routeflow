import { OPEN_ITEM_ISSUE_CODES } from "../opening-balance/open-items-profile";
import { STAGE_ISSUE_CODES } from "./stage-types";

/**
 * W-1437 PR-6 (R-2566 F1, R-2567): every issue code legacy-import writes, in ONE list, each classified.
 *
 * "defer": the batch that wrote the issue did NOT store its own copy of the document because ANOTHER live batch holds it
 * (same key, same transaction id, or the same number and customer under another source). Removing the holder would
 * leave the document nowhere, so `documentKeptForOthers` (`batch-removal.ts`) refuses while such an issue exists. This
 * is an allow-list: batch-removal reads `DEFER_TO_HELD_DOCUMENT_CODES` and nothing else.
 *
 * "own": the code says nothing about another batch holding the document (a parse defect, a hold on the batch's own
 * content, a file failure). Removing any batch is unaffected by it.
 *
 * `skip-codes.pin.spec.ts` fails when a code exists anywhere in legacy-import without an entry here.
 */
export type SkipCodeClass = "defer" | "own";

/** The codes that defer to a document held by another batch: the ONLY list batch-removal reads. */
export const DEFER_TO_HELD_DOCUMENT_CODES: readonly string[] = [
  STAGE_ISSUE_CODES.DUPLICATE_DOCUMENT,
  STAGE_ISSUE_CODES.DOCUMENT_CHANGED,
  STAGE_ISSUE_CODES.LINKED_MATCH_IN_OTHER_BATCH,
  STAGE_ISSUE_CODES.OPENING_ITEM_MATCH,
  OPEN_ITEM_ISSUE_CODES.OPEN_ITEM_KEY_TAKEN,
  // the same transaction id is already staged by another batch's document (it also names a same-batch case: over-refuse)
  STAGE_ISSUE_CODES.LINKED_MATCH_CONFLICT,
  // the retry hit a key another batch holds and the file failed whole
  STAGE_ISSUE_CODES.DOCUMENT_STAGED_CONCURRENTLY,
];

/**
 * Every other code. Stage writer: DUPLICATE_KEY_CONFLICT is two copies of ONE batch; LINKED_MATCH_CONFLICT holds a
 * document whose own key nobody else stores; DOCUMENT_STAGED_CONCURRENTLY fails the file whole and carries no key.
 * Then the open-items profile, then the parser, decoder and grouper (`LegacyIssueCode`, parse/legacy-issue.ts).
 */
export const OWN_ISSUE_CODES: readonly string[] = [
  STAGE_ISSUE_CODES.FILE_REFUSED,
  STAGE_ISSUE_CODES.FILE_ENCODING,
  STAGE_ISSUE_CODES.FILE_BLOCKED,
  STAGE_ISSUE_CODES.DOCUMENT_NOT_STORABLE,
  STAGE_ISSUE_CODES.AFTER_CUTOVER,
  STAGE_ISSUE_CODES.DUPLICATE_KEY_CONFLICT,
  STAGE_ISSUE_CODES.DOCUMENT_TOTAL_OUT_OF_RANGE,
  OPEN_ITEM_ISSUE_CODES.BAD_MONEY,
  OPEN_ITEM_ISSUE_CODES.BAD_DATE,
  OPEN_ITEM_ISSUE_CODES.BLANK_CUSTOMER,
  OPEN_ITEM_ISSUE_CODES.BLANK_DOCUMENT_NUMBER,
  OPEN_ITEM_ISSUE_CODES.BLANK_DUE_DATE,
  OPEN_ITEM_ISSUE_CODES.OPEN_ITEM_DUPLICATE,
  OPEN_ITEM_ISSUE_CODES.UNKNOWN_CUSTOMER,
  OPEN_ITEM_ISSUE_CODES.CANDIDATE_EXACT,
  OPEN_ITEM_ISSUE_CODES.OPEN_ITEM_CHANGED,
  "LEADING_BYTE_STRIPPED",
  "STRAY_BYTE_REPAIRED",
  "ENCODING_CHECK",
  "ROW_SHORT",
  "ROW_LONG",
  "BAD_QUANTITY",
  "MISSING_TOTAL",
  "BLANK_ROW",
  "BLANK_CUSTOMER_INHERITED",
  "CUSTOMER_CONFLICT",
  "DOCUMENT_DATE_CONFLICT",
  "MISSING_DATE",
  "VOIDED_NOT_ADDED",
];

export const SKIP_CODE_CLASS: Readonly<Record<string, SkipCodeClass>> = Object.fromEntries([
  ...DEFER_TO_HELD_DOCUMENT_CODES.map((c) => [c, "defer"] as const),
  ...OWN_ISSUE_CODES.map((c) => [c, "own"] as const),
]);
