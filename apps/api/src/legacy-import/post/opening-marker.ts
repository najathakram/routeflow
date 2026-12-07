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

/**
 * B3 (R-2506): the durable "posted" record of an opening item is an `ImportExternalRef` (no FK, so it outlives the
 * invoice or advance it points at), written in the SAME transaction as the post: `externalSource` = this constant,
 * `externalId` = the marker, `entityType` INVOICE for an invoice and PAYMENT for an advance credit, `entityId` = the
 * posted row's id. Binding rows use a lowercase `MigrationSource` name (zoho, quickbooks, csv, paper) and entityType
 * CUSTOMER, so this value cannot collide with one (same tenant, same externalId, same entityType). The unique index
 * `(tenantId, externalSource, externalId, entityType)` refuses a second write. PR-6's nothing-posted predicate and the
 * PR-11 unbind must read these refs as well as the marked rows.
 */
export const OPENING_POSTED_SOURCE = "opening-post";
export const OPENING_POSTED_ENTITY_TYPES = ["INVOICE", "PAYMENT"] as const;
