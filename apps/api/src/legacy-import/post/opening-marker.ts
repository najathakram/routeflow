import type { MigrationSource } from "@prisma/client";

/**
 * IF-3b ruling 1a: the opening marker (`legacyDocumentId` on a posted Invoice or AdvancePayment) is the staged identity
 * and nothing more: `${source}:${sourceKey}`. Staging already refuses a second row on (tenantId, source, sourceKey), so
 * a posted document can never be more distinct than its staged row. A written marker never changes.
 */
export function openingMarker(row: { source: MigrationSource; sourceKey: string }): string {
  return `${row.source}:${row.sourceKey}`;
}

/**
 * Ruling 1d SEAM NOW: every marker form a staged row may have been posted under. The writer and the planner test them
 * all. One form today; LATER L1 adds `txn:<space>:<id>` here, beside the old form, never instead of it.
 */
export function markerCandidates(row: {
  source: MigrationSource;
  sourceKey: string;
  sourceTxnSpace: string | null;
  sourceTxnId: string | null;
}): string[] {
  return [openingMarker(row)];
}
