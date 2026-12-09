import type { MigrationSource } from "@prisma/client";
import { normalizeCustomerName } from "../bind/customer-score";
import type { StagePlacement } from "./stage-rows";

/**
 * W-1437 PR-9 (decision 2026-12-02-quickbooks-finish, C2 and C3): the ONE writer of a staged document. A source document is
 * one `LegacySalesDocument` row whichever file arrives first, and each batch writes only its own contribution:
 *
 *  - the history file's contribution is the lines (`LegacySalesLine.batchId`) and `linesTotal`;
 *  - the open-items file's contribution is `sourceBalance`, `dueDate`, `total` and `openingBatchId`.
 *
 * The row itself (`batchId`, `fileId`) belongs to the batch that created it. A merge happens only for the same source and
 * key AND the same normalised customer ("Parent:Job" stays whole); another customer under the same number never merges.
 * `source` and `linksKnown` are required, never defaulted (L-384): a row of another source is refused, and a transaction
 * id is written or compared only when the adapter says the file carries links.
 *
 * Every transaction that writes the batch pointers first makes their deferred FKs immediate (ruling-pr8-line-fk), so a bad
 * pointer fails at its own statement. The caller holds the tenant transaction and, for removal, the business lock.
 */
export interface UpsertContext {
  at: StagePlacement;
  source: MigrationSource;
  linksKnown: boolean;
}

export type UpsertVerdict =
  { kind: "attached" } | { kind: "duplicate" } | { kind: "conflict"; message: string };

const CLEAR_OPENING = { sourceBalance: null, dueDate: null, total: null, openingBatchId: null };

const immediate = (tx: any) =>
  tx.$executeRaw`SET CONSTRAINTS "LegacySalesDocument_tenantId_openingBatchId_fkey", "LegacySalesLine_tenantId_batchId_fkey", "LegacyImportIssue_tenantId_heldByBatchId_fkey" IMMEDIATE`;

/** Inserts new document rows (and their lines) of one batch; the only create. `part` says which contribution they are. */
export async function insertDocuments(
  tx: any,
  ctx: Pick<UpsertContext, "source" | "linksKnown"> & { part: "HISTORY" | "OPENING" },
  docs: readonly any[],
  lines: readonly any[],
  lineChunk: number,
): Promise<void> {
  if (docs.length === 0) return;
  if (docs.some((d) => d.source !== ctx.source))
    throw new Error("document-upsert: source mismatch");
  await immediate(tx);
  const history = ctx.part === "HISTORY";
  await tx.legacySalesDocument.createMany({
    data: docs.map((d) => (history ? d : { ...d, openingBatchId: d.batchId })),
  });
  const batchOf = new Map(docs.map((d) => [d.id, d.batchId]));
  for (let i = 0; i < lines.length; i += lineChunk) {
    // eslint-disable-next-line no-await-in-loop
    await tx.legacySalesLine.createMany({
      data: lines
        .slice(i, i + lineChunk)
        .map((l) => ({ ...l, batchId: batchOf.get(l.documentId) })),
    });
  }
}

const sameCustomer = (a: string, b: string) =>
  normalizeCustomerName(a) === normalizeCustomerName(b);

const conflict = (message: string): UpsertVerdict => ({ kind: "conflict", message });
const txnClash = (n: string | null) =>
  conflict(`Document ${n ?? ""} carries another transaction id. It was not merged.`);

const mismatch = (number: string | null, staged: string, here: string) =>
  conflict(
    `Document ${number ?? ""} is ${staged} in another import and ${here} in this file. They were not merged.`,
  );

/** The txn-id columns this contribution may fill: only when links are known and the row has none (a different id conflicts). */
function txnPatch(ctx: UpsertContext, staged: any, space: string | null, id: string | null) {
  if (!ctx.linksKnown || id === null) return { patch: {}, clash: false };
  if (staged.sourceTxnId === null)
    return { patch: { sourceTxnSpace: space, sourceTxnId: id }, clash: false };
  return { patch: {}, clash: staged.sourceTxnId !== id || staged.sourceTxnSpace !== space };
}

/**
 * A history document meets the row an open-items batch staged (same source and key): its lines attach to that row. The
 * batch's own earlier lines go first, so a re-run is the same every time. Lines another history batch already attached
 * make this one a duplicate, never a second copy.
 */
export async function attachHistoryLines(
  tx: any,
  ctx: UpsertContext,
  staged: any,
  doc: { customerKey: string | null; sourceTxn?: { space: string; id: string } | null },
  row: { linesTotal: number },
  lines: readonly any[],
): Promise<UpsertVerdict> {
  if (!sameCustomer(staged.sourceCustomerKey, doc.customerKey ?? "")) {
    return mismatch(staged.sourceNumber, staged.sourceCustomerKey, doc.customerKey ?? "");
  }
  const txn = txnPatch(ctx, staged, doc.sourceTxn?.space ?? null, doc.sourceTxn?.id ?? null);
  if (txn.clash) return txnClash(staged.sourceNumber);
  await immediate(tx);
  await tx.legacySalesLine.deleteMany({
    where: { documentId: staged.id, batchId: ctx.at.batchId },
  });
  const others = await tx.legacySalesLine.findMany({
    where: { documentId: staged.id },
    select: { total: true },
  });
  if (others.length > 0) {
    const sum = others.reduce((s: number, l: any) => s + Number(l.total ?? 0), 0);
    const same = others.length === lines.length && Math.abs(sum - row.linesTotal) < 0.005;
    return same
      ? { kind: "duplicate" }
      : conflict(
          `Document ${staged.sourceNumber ?? ""} already has other lines from another import.`,
        );
  }
  await tx.legacySalesLine.createMany({
    data: lines.map((l) => ({
      ...l,
      documentId: staged.id,
      docDate: staged.docDate,
      batchId: ctx.at.batchId,
    })),
  });
  await tx.legacySalesDocument.update({
    where: { id: staged.id },
    data: { linesTotal: row.linesTotal, ...txn.patch },
  });
  return { kind: "attached" };
}

/**
 * An open item meets the row a history batch staged (same source and key): the balance, due date and original amount
 * attach to it and `openingBatchId` names this batch. A row that already carries another batch's balance is refused.
 */
export async function attachOpeningBalance(
  tx: any,
  ctx: UpsertContext,
  staged: any,
  row: any,
): Promise<UpsertVerdict> {
  if (!sameCustomer(staged.sourceCustomerKey, row.sourceCustomerKey)) {
    return mismatch(staged.sourceNumber, staged.sourceCustomerKey, row.sourceCustomerKey);
  }
  if (staged.openingBatchId !== null && staged.openingBatchId !== ctx.at.batchId) {
    return conflict(
      `Document ${staged.sourceNumber ?? ""} already carries an open balance from another import.`,
    );
  }
  const txn = txnPatch(ctx, staged, row.sourceTxnSpace, row.sourceTxnId);
  if (txn.clash) return txnClash(staged.sourceNumber);
  await immediate(tx);
  await tx.legacySalesDocument.update({
    where: { id: staged.id },
    data: {
      sourceBalance: row.sourceBalance,
      dueDate: row.dueDate,
      total: row.total,
      openingBatchId: ctx.at.batchId,
      ...txn.patch,
    },
  });
  return { kind: "attached" };
}

/**
 * The only delete of staged rows: removes the rows `scope` owns and withdraws only that batch's contribution from rows
 * another batch owns. A row owned here that carries another batch's part is handed to that batch (its file, its figures),
 * never deleted with this one. `scope.fileId` is a re-run of one file (its own rows only).
 */
export async function deleteOwnedRows(
  tx: any,
  tenantId: string,
  scope: { batchId: string; fileId?: string },
): Promise<void> {
  const X = scope.batchId;
  await immediate(tx);
  const owned = { tenantId, batchId: X, ...(scope.fileId ? { fileId: scope.fileId } : {}) };
  if (!scope.fileId) {
    await tx.legacySalesDocument.updateMany({
      where: { tenantId, openingBatchId: X, batchId: { not: X } },
      data: CLEAR_OPENING,
    });
    const foreign: { documentId: string }[] = await tx.legacySalesLine.findMany({
      where: { tenantId, batchId: X, document: { batchId: { not: X } } },
      select: { documentId: true },
      distinct: ["documentId"],
    });
    const ids = foreign.map((l) => l.documentId);
    if (ids.length > 0) {
      await tx.legacySalesLine.deleteMany({
        where: { tenantId, batchId: X, documentId: { in: ids } },
      });
      await tx.legacySalesDocument.updateMany({
        where: { id: { in: ids } },
        data: { linesTotal: 0 },
      });
    }
  }
  // owned rows that carry an open balance of another batch: the row goes to that batch's file, as its own open item
  for (const r of await tx.legacySalesDocument.findMany({
    where: { ...owned, openingBatchId: { not: X } },
  })) {
    // eslint-disable-next-line no-await-in-loop
    const file = await tx.legacyImportFile.findFirst({
      where: { batchId: r.openingBatchId, kind: "OPEN_ITEMS" },
      select: { id: true },
    });
    if (!file) continue;
    // eslint-disable-next-line no-await-in-loop
    await tx.legacySalesLine.deleteMany({ where: { documentId: r.id } });
    // eslint-disable-next-line no-await-in-loop
    await tx.legacySalesDocument.update({
      where: { id: r.id },
      data: { batchId: r.openingBatchId, fileId: file.id, linesTotal: 0 },
    });
  }
  // owned rows that carry lines of another batch: the row goes to that batch's file, as its own history document
  const carried: { documentId: string; batchId: string | null }[] =
    await tx.legacySalesLine.findMany({
      where: { tenantId, batchId: { not: X }, document: owned },
      select: { documentId: true, batchId: true },
      distinct: ["documentId"],
    });
  for (const c of carried) {
    // eslint-disable-next-line no-await-in-loop
    const file = await tx.legacyImportFile.findFirst({
      where: { batchId: c.batchId as string, kind: { not: "OPEN_ITEMS" } },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    if (!file) continue;
    // eslint-disable-next-line no-await-in-loop
    await tx.legacySalesDocument.update({
      where: { id: c.documentId },
      data: { batchId: c.batchId as string, fileId: file.id, ...CLEAR_OPENING },
    });
  }
  await tx.legacySalesDocument.deleteMany({ where: owned });
}
