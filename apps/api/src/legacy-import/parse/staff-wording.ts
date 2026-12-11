/**
 * W-1437 staff wording: the one home of the import's shared or reused staff sentences, so a sentence never drifts
 * between the history import and the opening balances. Two of them (the linked-import and duplicate-document lines)
 * have a single user today. Text only: no code, status or control flow lives here. Each line says what is wrong and
 * what to do next.
 */

import { formatDate } from "../../messaging/messaging.helpers";

/** A file with no content, or no header row: it holds nothing to read. */
export const EMPTY_FILE_MESSAGE = "This file is empty. Export the report again and upload it.";

/** A row (history) or an open item with no document number. */
export const BLANK_DOCUMENT_NUMBER_MESSAGE =
  "No document number. Add one in your accounting software and export again.";

/** A document the business already holds, so it was not stored again. */
export const DUPLICATE_DOCUMENT_MESSAGE = "Already in an import. Skipped.";

/** A linked file whose document sits in another import. */
export const LINKED_IN_OTHER_IMPORT_MESSAGE =
  "This document is already in another import. If that import is not posted yet, remove it, then upload both files together.";

/** "March 25, 2026" for a YYYY-MM-DD day. Built in UTC so a date-only value never shifts by a day. */
const dayText = (day: string): string => formatDate(new Date(`${day}T00:00:00Z`));

/** A document dated after the business's start (cutover) day; both days are YYYY-MM-DD. */
export const afterStartDateMessage = (docDay: string, startDay: string): string =>
  `Dated ${dayText(docDay)}, after your start date of ${dayText(startDay)}. Skipped: enter it in RouteFlow.`;

/** Added to a date question: the file was read, but none of it was stored until the question is answered. */
export const NOTHING_SAVED_MESSAGE = "Nothing was saved from this file yet.";
