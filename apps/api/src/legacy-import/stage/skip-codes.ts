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

export const SKIP_CODE_CLASS: Readonly<Record<string, SkipCodeClass>> = {
  // --- defer: skipped because another live batch holds the document ---
  [STAGE_ISSUE_CODES.DUPLICATE_DOCUMENT]: "defer",
  [STAGE_ISSUE_CODES.DOCUMENT_CHANGED]: "defer",
  [STAGE_ISSUE_CODES.LINKED_MATCH_IN_OTHER_BATCH]: "defer",
  [STAGE_ISSUE_CODES.OPENING_ITEM_MATCH]: "defer",
  [OPEN_ITEM_ISSUE_CODES.OPEN_ITEM_KEY_TAKEN]: "defer",

  // --- own: stage writer ---
  [STAGE_ISSUE_CODES.FILE_REFUSED]: "own",
  [STAGE_ISSUE_CODES.FILE_ENCODING]: "own",
  [STAGE_ISSUE_CODES.FILE_BLOCKED]: "own",
  [STAGE_ISSUE_CODES.DOCUMENT_NOT_STORABLE]: "own",
  [STAGE_ISSUE_CODES.AFTER_CUTOVER]: "own",
  [STAGE_ISSUE_CODES.DUPLICATE_KEY_CONFLICT]: "own", // both copies are of ONE batch
  [STAGE_ISSUE_CODES.LINKED_MATCH_CONFLICT]: "own", // the held document's own key is stored by nobody else
  [STAGE_ISSUE_CODES.DOCUMENT_TOTAL_OUT_OF_RANGE]: "own",
  [STAGE_ISSUE_CODES.DOCUMENT_STAGED_CONCURRENTLY]: "own", // the file failed whole; carries no document key

  // --- own: open-items profile ---
  [OPEN_ITEM_ISSUE_CODES.BAD_MONEY]: "own",
  [OPEN_ITEM_ISSUE_CODES.BAD_DATE]: "own",
  [OPEN_ITEM_ISSUE_CODES.BLANK_CUSTOMER]: "own",
  [OPEN_ITEM_ISSUE_CODES.BLANK_DOCUMENT_NUMBER]: "own",
  [OPEN_ITEM_ISSUE_CODES.BLANK_DUE_DATE]: "own",
  [OPEN_ITEM_ISSUE_CODES.OPEN_ITEM_DUPLICATE]: "own",
  [OPEN_ITEM_ISSUE_CODES.UNKNOWN_CUSTOMER]: "own",
  [OPEN_ITEM_ISSUE_CODES.OPEN_ITEM_CHANGED]: "own",

  // --- own: parser, decoder and grouper (`LegacyIssueCode`, parse/legacy-issue.ts) ---
  LEADING_BYTE_STRIPPED: "own",
  STRAY_BYTE_REPAIRED: "own",
  ENCODING_CHECK: "own",
  ROW_SHORT: "own",
  ROW_LONG: "own",
  BAD_QUANTITY: "own",
  MISSING_TOTAL: "own",
  BLANK_ROW: "own",
  BLANK_CUSTOMER_INHERITED: "own",
  CUSTOMER_CONFLICT: "own",
  DOCUMENT_DATE_CONFLICT: "own",
  MISSING_DATE: "own",
  VOIDED_NOT_ADDED: "own",
};

/** The codes that defer to a document held by another batch: the ONLY list batch-removal reads. */
export const DEFER_TO_HELD_DOCUMENT_CODES: readonly string[] = Object.entries(SKIP_CODE_CLASS)
  .filter(([, c]) => c === "defer")
  .map(([code]) => code);
