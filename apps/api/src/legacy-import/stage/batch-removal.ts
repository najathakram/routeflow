import {
  markerCandidates,
  OPENING_POSTED_ENTITY_TYPES,
  OPENING_POSTED_SOURCE,
} from "../post/opening-marker";
import { advisoryXactLock } from "../../common/db-locks";
import { DEAD_BATCH_STATUSES } from "./stage-constants";
import { DEFER_TO_HELD_DOCUMENT_CODES } from "./skip-codes";
import { deleteOwnedRows } from "./document-upsert";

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
      where: { OR: [{ batchId }, { openingBatchId: batchId }] },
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
  /** The other live batches that hold documents they skipped during staging, oldest first. */
  batches: { id: string; fileName: string | null; uploadedAt: Date }[];
  /** The first five skipped documents, by number. */
  documents: string[];
  /**
   * True when removing the named batch first would work: it is the only live batch with skipped documents, so nothing
   * else blocks it. False when every candidate is itself blocked (two batches skipped documents against each other).
   */
  orderWorks: boolean;
  /** True when the one holder named is itself posted, so removing it first cannot work either. */
  holderPosted: boolean;
}

/** The 409 text. One place, so the wording is unit-tested without a database. */
export function keptForOthersMessage(k: KeptForOthers): string {
  if (!k.orderWorks) {
    return "No import in this business can be removed right now; this is being fixed (support reference W-1845).";
  }
  const docs = k.documents.length > 0 ? ` (${k.documents.join(", ")})` : "";
  const names = k.batches
    .map((b) => `${b.fileName ?? "an import"}, uploaded ${b.uploadedAt.toISOString().slice(0, 10)}`)
    .join("; ");
  // W-1916: the line between the two texts. A holder that can still be removed gets the short sentence that names it
  // (file and upload day). The skipped documents are not listed there; they still travel in the response `documents`.
  // A posted holder keeps the long text below, because removing it is not possible and staff need the reason.
  if (!k.holderPosted) {
    return `Another import is waiting on this one. Remove ${names} first, or keep both.`;
  }
  const head = `Another import has documents it skipped during staging${docs}: ${names}.`;
  return `${head} That import is already posted and cannot be removed, so this import cannot be removed either.`;
}

/**
 * Before the provenance columns of PR-8 there is no link from a skip to the batch that held the document, so nothing is
 * inferred (a key, a transaction id and a normalised number each match differently, and a missed match loses a document).
 * A batch is kept for others whenever ANY other live batch of the business holds ANY issue whose code defers to a held
 * document (`DEFER_TO_HELD_DOCUMENT_CODES`, `skip-codes.ts`, the only list read here). Over-refusing is the safe side.
 * PR-8 narrows this to the stored link (W-1845). The caller holds the business `opening-items` lock.
 */
export async function documentKeptForOthers(
  tx: any,
  tenantId: string,
  batchId: string,
): Promise<KeptForOthers | null> {
  // an import with no staged rows holds no document, so no skip can depend on it (master removed it)
  if (
    (await tx.legacySalesDocument.count({
      where: { OR: [{ batchId }, { openingBatchId: batchId }] },
    })) === 0
  ) {
    return null;
  }
  const where = {
    tenantId,
    code: { in: [...DEFER_TO_HELD_DOCUMENT_CODES] },
    batch: { status: { notIn: [...DEAD_BATCH_STATUSES] } },
  };
  const holders: { batchId: string }[] = await tx.legacyImportIssue.findMany({
    where,
    select: { batchId: true },
    distinct: ["batchId"],
  });
  const others = holders.filter((h) => h.batchId !== batchId);
  if (others.length === 0) return null;
  const skipped: { sourceDocKey: string | null }[] = await tx.legacyImportIssue.findMany({
    where: { ...where, batchId: { not: batchId }, sourceDocKey: { not: null } },
    select: { sourceDocKey: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 100,
  });
  const batches = await tx.legacyImportBatch.findMany({
    where: { tenantId, id: { in: others.map((h) => h.batchId) } },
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
    documents: [...new Set(skipped.map((d) => numberOf(d.sourceDocKey as string)))].slice(0, 5),
    orderWorks: holders.length === 1,
    holderPosted: holders.length === 1 && !(await nothingPosted(tx, tenantId, others[0]!.batchId)),
  };
}

/**
 * Batch removal's delete of a batch's staged rows (documents and issues), under the business `opening-items` lock and the
 * defer check above. It is the ONLY guarded delete: the failure paths (a failed file, a failed batch, a re-run clear, a
 * same-batch key conflict) keep master's behaviour (SA-1346 B1: a failed batch discards its rows) until the stored link
 * of PR-8 (W-1845) lets the database itself refuse what another batch points at. Returns false when it kept the rows.
 */
export async function deleteStagedRowsGuarded(
  tx: any,
  tenantId: string,
  batchId: string,
): Promise<boolean> {
  await advisoryXactLock(tx, "legacy-import-file", `opening-items:${tenantId}`);
  if (await documentKeptForOthers(tx, tenantId, batchId)) return false;
  await deleteOwnedRows(tx, tenantId, { batchId });
  await tx.legacyImportIssue.deleteMany({ where: { batchId } });
  return true;
}
