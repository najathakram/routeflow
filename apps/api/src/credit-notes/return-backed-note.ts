import { DEAD_RETURN_STATUSES } from "../returns/return-statuses";

/**
 * W-1473 PR-A: the ONE rule for "this credit note backs a return": a Return points at it (`creditNoteId`) and is not
 * CANCELLED or REJECTED. Notes from before 2026-07-30 have no `refundMethod`, so it is never part of the rule.
 * Dead statuses come from `DEAD_RETURN_STATUSES`. Helpers: `returnBackingNoteWhere` (one note),
 * `returnBackingNotesWhere` (a list), `RETURN_BACKS_ANY_NOTE_WHERE` (any note). Void refusal, reissue refusal, undo
 * preview, the invoice void guard and the credit tile all read them.
 */
export const LIVE_RETURN_STATUS_WHERE = { notIn: DEAD_RETURN_STATUSES };

/** Where for a Return that backs the given note id. */
export const returnBackingNoteWhere = (creditNoteId: string) => ({
  creditNoteId,
  status: LIVE_RETURN_STATUS_WHERE,
});

/** Where for a live Return that backs any of the given note ids. */
export const returnBackingNotesWhere = (creditNoteIds: string[]) => ({
  creditNoteId: { in: creditNoteIds },
  status: LIVE_RETURN_STATUS_WHERE,
});

/** Where for every live Return that backs some note. */
export const RETURN_BACKS_ANY_NOTE_WHERE = {
  creditNoteId: { not: null },
  status: LIVE_RETURN_STATUS_WHERE,
};
