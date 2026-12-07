import {
  markerCandidates,
  OPENING_POSTED_ENTITY_TYPES,
  OPENING_POSTED_SOURCE,
} from "../post/opening-marker";
import { DEAD_BATCH_STATUSES } from "./stage-constants";
import { STAGE_ISSUE_CODES } from "./stage-types";

/**
 * W-1437 PR-6 (decision 2026-12-02-quickbooks-finish): when a batch may be removed. The ONE place for both rules, read
 * inside the remove transaction (the caller holds the per-business `opening-items` lock, the poster's own, so a post
 * and a removal never interleave).
 *
 * 1. `nothingPosted`: nothing of the batch is posted. A staged row is posted when its opening marker is on an Invoice or
 *    an AdvancePayment (`legacyDocumentId`) or has a posted-ref (`ImportExternalRef`, which outlives the document it
 *    points at). Every marker form of the row counts (`markerCandidates`).
 * 2. `documentKeptForOthers`: another live batch skipped a document as "already staged" because this batch holds it.
 *    Removing this batch would lose that document; the other batch goes first.
 */
const PAGE = 1000;

/** The batch's staged documents, a page at a time (a document is never held whole in memory). */
async function* documentPages<T extends { id: string }>(
  tx: any,
  batchId: string,
  select: Record<string, true>,
): AsyncGenerator<T[]> {
  let after: string | undefined;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const rows: T[] = await tx.legacySalesDocument.findMany({
      where: { batchId },
      select: { id: true, ...select },
      orderBy: { id: "asc" },
      take: PAGE,
      ...(after ? { cursor: { id: after }, skip: 1 } : {}),
    });
    if (rows.length === 0) return;
    yield rows;
    after = rows[rows.length - 1]!.id;
  }
}

export async function nothingPosted(tx: any, tenantId: string, batchId: string): Promise<boolean> {
  for await (const rows of documentPages<{
    id: string;
    source: any;
    sourceKey: string;
    sourceTxnSpace: string | null;
    sourceTxnId: string | null;
  }>(tx, batchId, { source: true, sourceKey: true, sourceTxnSpace: true, sourceTxnId: true })) {
    const markers = [...new Set(rows.flatMap((r) => markerCandidates(r)))];
    const marked = { tenantId, legacyDocumentId: { in: markers } };
    const refs = {
      tenantId,
      externalSource: OPENING_POSTED_SOURCE,
      entityType: { in: [...OPENING_POSTED_ENTITY_TYPES] },
      externalId: { in: markers },
    };
    if (
      (await tx.invoice.count({ where: marked })) > 0 ||
      (await tx.advancePayment.count({ where: marked })) > 0 ||
      (await tx.importExternalRef.count({ where: refs })) > 0
    ) {
      return false;
    }
  }
  return true;
}

/** The id of another live batch that deduplicated a document against this one, or null. */
export async function documentKeptForOthers(tx: any, batchId: string): Promise<string | null> {
  for await (const docs of documentPages<{ id: string; sourceKey: string }>(tx, batchId, {
    sourceKey: true,
  })) {
    const hit = await tx.legacyImportIssue.findFirst({
      where: {
        batchId: { not: batchId },
        code: STAGE_ISSUE_CODES.DUPLICATE_DOCUMENT,
        sourceDocKey: { in: docs.map((d) => d.sourceKey) },
        batch: { status: { notIn: [...DEAD_BATCH_STATUSES] } },
      },
      select: { batchId: true },
    });
    if (hit) return hit.batchId;
  }
  return null;
}
