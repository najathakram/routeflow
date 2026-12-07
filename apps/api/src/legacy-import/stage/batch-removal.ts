import {
  markerCandidates,
  OPENING_POSTED_ENTITY_TYPES,
  OPENING_POSTED_SOURCE,
} from "../post/opening-marker";
import { DEAD_BATCH_STATUSES } from "./stage-constants";
import { DEFER_TO_HELD_DOCUMENT_CODES } from "./skip-codes";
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

/** `<signClass>:<normalised number>`: the number part, the one thing another source's key shares with this one. */
const numberOf = (key: string) => key.slice(key.indexOf(":") + 1);
const SIGN_PREFIXES = ["untyped+", "untyped-"] as const;

/**
 * The id of another live batch that skipped a document because this batch holds it, or null. "Skipped because held" is
 * the allow-list `DEFER_TO_HELD_DOCUMENT_CODES` (`skip-codes.ts`), the only thing read here. An issue names the skipped
 * document by its own key: for the codes that match by key that is this batch's key. `OPENING_ITEM_MATCH` also matches
 * across sources and sign classes (same normalised number and customer), so it is looked up by number under both sign
 * classes: it can refuse a removal the exact customer match would not (safe: refuse, never lose).
 */
export async function documentKeptForOthers(tx: any, batchId: string): Promise<string | null> {
  const live = {
    batchId: { not: batchId },
    batch: { status: { notIn: [...DEAD_BATCH_STATUSES] } },
  };
  for await (const docs of documentPages<{ id: string; sourceKey: string }>(tx, batchId, {
    sourceKey: true,
  })) {
    const keys = docs.map((d) => d.sourceKey);
    const byNumber = [
      ...new Set(keys.flatMap((k) => SIGN_PREFIXES.map((p) => `${p}:${numberOf(k)}`))),
    ];
    const hit = await tx.legacyImportIssue.findFirst({
      where: {
        ...live,
        OR: [
          { code: { in: [...DEFER_TO_HELD_DOCUMENT_CODES] }, sourceDocKey: { in: keys } },
          { code: STAGE_ISSUE_CODES.OPENING_ITEM_MATCH, sourceDocKey: { in: byNumber } },
        ],
      },
      select: { batchId: true },
    });
    if (hit) return hit.batchId;
  }
  return null;
}
