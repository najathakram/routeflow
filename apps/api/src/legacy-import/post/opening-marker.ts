import type { MigrationSource } from "@prisma/client";

/**
 * IF-3b ruling 1a: the opening marker (`legacyDocumentId` on a posted Invoice or AdvancePayment) is the staged identity
 * and nothing more; staging already holds (tenantId, source, sourceKey) unique. A written marker never changes.
 */
export function openingMarker(row: { source: MigrationSource; sourceKey: string }): string {
  return `${row.source}:${row.sourceKey}`;
}

/** Ruling 1d seam: every marker form a staged row may carry; L1 adds `txn:<space>:<id>` beside, never instead. */
export function markerCandidates(row: {
  source: MigrationSource;
  sourceKey: string;
  sourceTxnSpace: string | null;
  sourceTxnId: string | null;
}): string[] {
  return [openingMarker(row)];
}
