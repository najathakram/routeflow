/**
 * W-1984: the open invoice dispute, as a staff-only list-row field. It rides the invoice list's own read (an include, so
 * no extra database call: the list-query-count ratchet holds) and is mapped here, so the dispute columns are read only
 * under collections/. A buyer's list never includes it.
 */
export const DISPUTE_FLAG_INCLUDE = {
  followUpState: { select: { disputeOpenedAt: true, disputeReason: true } },
} as const;

export interface DisputeFlag {
  reason: string;
  openedAt: string;
  by: null;
}

/** The row's `dispute` field (null when none is open) and no raw `followUpState`. */
export function disputeFlagOf(inv: {
  followUpState?: { disputeOpenedAt: Date | null; disputeReason: string | null } | null;
}): { dispute: DisputeFlag | null } {
  const s = inv.followUpState;
  return {
    dispute: s?.disputeOpenedAt
      ? { reason: s.disputeReason ?? "", openedAt: s.disputeOpenedAt.toISOString(), by: null }
      : null,
  };
}
