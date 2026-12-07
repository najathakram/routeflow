import {
  markerCandidates,
  OPENING_POSTED_ENTITY_TYPES,
  OPENING_POSTED_SOURCE,
} from "../post/opening-marker";
import { DEAD_BATCH_STATUSES } from "./stage-constants";
import { DEFER_TO_HELD_DOCUMENT_CODES } from "./skip-codes";

/**
 * W-1437 PR-6 (decision 2026-12-02-quickbooks-finish): when a batch may be removed. The ONE place for both rules, read
 * inside the remove transaction (the caller holds the per-business `opening-items` lock, the poster's own, so a post
 * and a removal never interleave).
 *
 * 1. `nothingPosted`: nothing of the batch is posted. A staged row is posted when its opening marker is on an Invoice or
 *    an AdvancePayment (`legacyDocumentId`) or has a posted-ref (`ImportExternalRef`, which outlives the document it
 *    points at). Every marker form of the row counts (`markerCandidates`).
 * 2. `documentKeptForOthers`: another live batch of the business skipped a document because some batch holds it (a
 *    defer-class issue, `skip-codes.ts`). Until PR-8 stores the link, removal refuses on any such issue and names them.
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

/** A document key as staff read it: the number without the sign-class prefix (`untyped+:1001` is invoice 1001). */
const numberOf = (key: string) => key.slice(key.indexOf(":") + 1);

export interface KeptForOthers {
  /** The other live batches that skipped documents this batch may hold, oldest first. */
  batches: { id: string; fileName: string | null; uploadedAt: Date }[];
  /** The first five skipped documents, by number. */
  documents: string[];
}

/**
 * Before the provenance columns of PR-8 there is no link from a skip to the batch that held the document, so nothing is
 * inferred (a key, a transaction id and a normalised number each match differently, and a missed match loses a document).
 * A batch is kept for others whenever ANY other live batch of the business holds ANY issue whose code defers to a held
 * document (`DEFER_TO_HELD_DOCUMENT_CODES`, `skip-codes.ts`, the only list read here). Over-refusing is the safe side.
 * PR-8 narrows this to the stored link. The caller holds the business `opening-items` lock.
 */
export async function documentKeptForOthers(
  tx: any,
  tenantId: string,
  batchId: string,
): Promise<KeptForOthers | null> {
  const where = {
    tenantId,
    batchId: { not: batchId },
    code: { in: [...DEFER_TO_HELD_DOCUMENT_CODES] },
    batch: { status: { notIn: [...DEAD_BATCH_STATUSES] } },
  };
  const first = await tx.legacyImportIssue.findFirst({ where, select: { id: true } });
  if (!first) return null;
  const skipped: { sourceDocKey: string | null }[] = await tx.legacyImportIssue.findMany({
    where: { ...where, sourceDocKey: { not: null } },
    select: { sourceDocKey: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 5,
  });
  const batches = await tx.legacyImportBatch.findMany({
    where: {
      tenantId,
      id: { not: batchId },
      status: where.batch.status,
      issues: { some: { code: where.code } },
    },
    select: { id: true, createdAt: true, files: { select: { fileName: true }, take: 1 } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 5,
  });
  return {
    batches: batches.map((b: { id: string; createdAt: Date; files: { fileName: string }[] }) => ({
      id: b.id,
      fileName: b.files[0]?.fileName ?? null,
      uploadedAt: b.createdAt,
    })),
    documents: skipped.map((d) => numberOf(d.sourceDocKey as string)),
  };
}
