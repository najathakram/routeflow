import type { ReturnStatus } from "@prisma/client";

/**
 * W-1473 PR-A: the ONE rule for "this credit note backs a return": a Return points at it (`creditNoteId`) and is not
 * CANCELLED or REJECTED. Notes from before 2026-07-30 have no `refundMethod`, so it is never part of the rule.
 * Spread it into a `return` where: `{ ...LIVE_RETURN_BACKED_WHERE, creditNoteId: id }` (one note) or leave
 * `creditNoteId` as is (any note). Void refusal, reissue refusal, undo preview and the credit tile all read it.
 */
export const LIVE_RETURN_STATUS_WHERE = { notIn: ["CANCELLED", "REJECTED"] as ReturnStatus[] };

/** Where for a Return that backs the given note id. */
export const returnBackingNoteWhere = (creditNoteId: string) => ({
  creditNoteId,
  status: LIVE_RETURN_STATUS_WHERE,
});

/** Where for every live Return that backs some note. */
export const RETURN_BACKS_ANY_NOTE_WHERE = {
  creditNoteId: { not: null },
  status: LIVE_RETURN_STATUS_WHERE,
};
